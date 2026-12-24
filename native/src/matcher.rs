//! 高性能分段 glob 匹配器（输入为 JS `expandBraces` 展开后的模式列表）。
//!
//! 语义与 `src/glob.js` 的 `compileGlob` 对齐：
//! - `**` 跨零层或多层完整目录；末尾 `**` 至少匹配一层非空段；`a/**` 不匹配 `a` 本身。
//! - `hidden` 对应 JS 的 `dot`（工具入参 `input.hidden`）：为 `false` 时，`*` / `?` / `[]` / `**`
//!   均不跨越以 `.` 开头的段，但模式段显式以 `.` 开头（如 `.env*`、`.config`）仍可命中点文件；
//!   为 `true` 时通配符也可匹配点开头的段。
//! - 模式与候选路径中的 `\` 统一归一化为 `/`，剥离开头重复的 `./` 与末尾的 `/`。
//! - 单个非 `**` 段内部绝不跨 `/` 匹配；`*`、`?`、`[abc]`、`[a-z]`、`[!abc]`/`[^abc]` 完整支持。
//!
//! 性能与资源保证：
//! - 纯 `std` 实现；`test` / `can_descend` 在常见已归一化路径上零堆分配（栈上位图 + 流式切段）。
//! - 段级匹配使用 `u64` 位并行 NFA（无回溯，严格线性时间），模式段级使用 NFA 状态集位图模拟，
//!   彻底避免正则/通配符组合爆炸与灾难性回溯。
//! - 仅在前缀状态已经不能接受更多路径段时剪枝。

use std::borrow::Cow;

/// 跨段 NFA 栈上位图的最大字数：34 * 64 = 2176 位。
/// 4096 字符以内的模式最多约 2048 段（`a/` 重复），完全覆盖且留有裕量。
const MAX_PATTERN_WORDS: usize = 34;

/// 字符大小写比较（与 ASCII 快路径优先，非 ASCII 退回 Unicode 小写展开比较）。
#[inline]
fn char_eq(a: char, b: char, case_sensitive: bool) -> bool {
    if a == b {
        return true;
    }
    if case_sensitive {
        return false;
    }
    if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(&b)
    } else {
        a.to_lowercase().eq(b.to_lowercase())
    }
}

/// 判断字符是否落在字符组区间内（支持不区分大小写）。
#[inline]
fn range_contains(lo: char, hi: char, c: char, case_sensitive: bool) -> bool {
    if lo <= c && c <= hi {
        return true;
    }
    if case_sensitive {
        return false;
    }
    if c.is_ascii() && lo.is_ascii() && hi.is_ascii() {
        let l = c.to_ascii_lowercase();
        let u = c.to_ascii_uppercase();
        return (lo <= l && l <= hi) || (lo <= u && u <= hi);
    }
    for lc in c.to_lowercase() {
        if lo <= lc && lc <= hi {
            return true;
        }
    }
    for uc in c.to_uppercase() {
        if lo <= uc && uc <= hi {
            return true;
        }
    }
    false
}

/// 单段内 token 对单个字符的匹配（段字符串本身不含 `/`）。
#[inline]
fn token_matches(tok: &Token, c: char, case_sensitive: bool) -> bool {
    match tok {
        Token::Star => c != '/',
        Token::Any => c != '/',
        Token::Literal(ch) => char_eq(*ch, c, case_sensitive),
        Token::Class { negated, ranges } => {
            if c == '/' {
                return false;
            }
            let mut found = false;
            for &(lo, hi) in ranges {
                if range_contains(lo, hi, c, case_sensitive) {
                    found = true;
                    break;
                }
            }
            if *negated {
                !found
            } else {
                found
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Star,
    Any,
    Literal(char),
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

/// 单段 NFA 的 epsilon 闭包：`*` 可不消费字符直接进入下一位。
#[inline]
fn close_seg_u64(mut state: u64, star_mask: u64) -> u64 {
    loop {
        let next = state | ((state & star_mask) << 1);
        if next == state {
            return next;
        }
        state = next;
    }
}

/// 段内 NFA 消费一个字符后的状态迁移。
/// 位含义：第 `i` 位（`i < m_tok`）表示“下一个待匹配 token 为第 `i` 个”，第 `m_tok` 位为接受位。
#[inline]
fn seg_step_u64(
    active: u64,
    c: char,
    star_mask: u64,
    active_tokens: &[(u64, Token)],
    case_sensitive: bool,
) -> u64 {
    // Star token 消费字符后停留在原位
    let mut next_raw = active & star_mask;
    for &(bit, ref tok) in active_tokens {
        if (active & bit) != 0 && token_matches(tok, c, case_sensitive) {
            next_raw |= bit << 1;
        }
    }
    close_seg_u64(next_raw, star_mask)
}

#[derive(Clone, Debug, PartialEq)]
enum SegKind {
    /// 纯字面量段（无 `*` / `?` / 有效字符组）
    Exact {
        text: String,
        lower: String,
        ascii: bool,
    },
    /// 单独的 `*` 段
    Star,
    /// `*<纯字面量后缀>` 形式，如 `*.ts`、`*.json`，直接走尾部比较
    Suffix {
        suffix: String,
        lower_suffix: String,
        ascii: bool,
    },
    /// `u64` 位并行 NFA（token 数 <= 63）
    BitNfa {
        star_mask: u64,
        init_active: u64,
        accept_bit: u64,
        active_tokens: Vec<(u64, Token)>,
    },
    /// 超长段模式（token 数 > 63）使用贪婪单星回退算法
    Greedy { tokens: Vec<Token> },
}

#[derive(Clone, Debug, PartialEq)]
struct SegmentMatcher {
    dot_guard: bool,
    case_sensitive: bool,
    kind: SegKind,
}

/// 解析 `[...]` 字符组；未闭合或空组返回 `Ok(None)`（按字面量 `[` 处理，与 JS 一致）。
/// 范围逆序（如 `[z-a]`）在 JS `new RegExp` 中同样抛错，这里返回 `Err`。
fn parse_class(chars: &[char], start: usize) -> Result<Option<(Token, usize)>, String> {
    let mut j = start + 1;
    let mut negated = false;
    if j < chars.len() && (chars[j] == '!' || chars[j] == '^') {
        negated = true;
        j += 1;
    }
    let first_body = j;
    // 紧跟在 `[` 或 `[!` 后的 `]` 视作字面量
    if j < chars.len() && chars[j] == ']' {
        j += 1;
    }
    while j < chars.len() && chars[j] != ']' {
        j += 1;
    }
    if j >= chars.len() || j == first_body {
        return Ok(None);
    }

    let raw = &chars[first_body..j];
    let mut ranges = Vec::new();
    let mut k = 0usize;
    while k < raw.len() {
        if k + 2 < raw.len() && raw[k + 1] == '-' {
            let lo = raw[k];
            let hi = raw[k + 2];
            if lo > hi {
                return Err(format!("字符组范围逆序: [{}-{}]", lo, hi));
            }
            ranges.push((lo, hi));
            k += 3;
        } else {
            ranges.push((raw[k], raw[k]));
            k += 1;
        }
    }
    Ok(Some((Token::Class { negated, ranges }, j + 1)))
}

impl SegmentMatcher {
    fn compile(seg: &str, hidden: bool, case_sensitive: bool) -> Result<Self, String> {
        // 与 JS 一致：模式段非 `.` 开头时附加 (?!\.) 约束
        let dot_guard = !hidden && !seg.starts_with('.');
        let chars: Vec<char> = seg.chars().collect();
        let mut tokens: Vec<Token> = Vec::new();
        let mut i = 0usize;
        while i < chars.len() {
            match chars[i] {
                '*' => {
                    // 合并相邻 `*`，消除冗余状态
                    if !matches!(tokens.last(), Some(Token::Star)) {
                        tokens.push(Token::Star);
                    }
                    i += 1;
                }
                '?' => {
                    tokens.push(Token::Any);
                    i += 1;
                }
                '[' => {
                    if let Some((tok, next_i)) = parse_class(&chars, i)? {
                        tokens.push(tok);
                        i = next_i;
                    } else {
                        tokens.push(Token::Literal('['));
                        i += 1;
                    }
                }
                ch => {
                    tokens.push(Token::Literal(ch));
                    i += 1;
                }
            }
        }

        let m_tok = tokens.len();
        let kind = if tokens.iter().all(|t| matches!(t, Token::Literal(_))) {
            let text: String = tokens
                .iter()
                .filter_map(|t| match t {
                    Token::Literal(c) => Some(*c),
                    _ => None,
                })
                .collect();
            let lower: String = text.chars().flat_map(char::to_lowercase).collect();
            let ascii = text.is_ascii();
            SegKind::Exact { text, lower, ascii }
        } else if m_tok == 1 && matches!(tokens[0], Token::Star) {
            SegKind::Star
        } else if m_tok >= 2
            && matches!(tokens[0], Token::Star)
            && tokens[1..].iter().all(|t| matches!(t, Token::Literal(_)))
        {
            let suffix: String = tokens[1..]
                .iter()
                .filter_map(|t| match t {
                    Token::Literal(c) => Some(*c),
                    _ => None,
                })
                .collect();
            let lower_suffix: String = suffix.chars().flat_map(char::to_lowercase).collect();
            let ascii = suffix.is_ascii();
            SegKind::Suffix {
                suffix,
                lower_suffix,
                ascii,
            }
        } else if m_tok < 64 {
            let mut star_mask = 0u64;
            let mut active_tokens = Vec::new();
            for (idx, tok) in tokens.iter().enumerate() {
                let bit = 1u64 << idx;
                if matches!(tok, Token::Star) {
                    star_mask |= bit;
                } else {
                    active_tokens.push((bit, tok.clone()));
                }
            }
            let init_active = close_seg_u64(1, star_mask);
            let accept_bit = 1u64 << m_tok;
            return Ok(SegmentMatcher {
                dot_guard,
                case_sensitive,
                kind: SegKind::BitNfa {
                    star_mask,
                    init_active,
                    accept_bit,
                    active_tokens,
                },
            });
        } else {
            SegKind::Greedy {
                tokens: tokens.clone(),
            }
        };

        Ok(SegmentMatcher {
            dot_guard,
            case_sensitive,
            kind,
        })
    }

    /// 判断本段是否匹配单个路径段 `s`（`s` 不应包含 `/`）。
    #[inline]
    fn matches(&self, s: &str) -> bool {
        if self.dot_guard && s.starts_with('.') {
            return false;
        }
        match &self.kind {
            SegKind::Star => true,
            SegKind::Exact { text, lower, ascii } => {
                if self.case_sensitive {
                    s == text.as_str()
                } else if *ascii {
                    s.eq_ignore_ascii_case(text.as_str())
                } else {
                    s.chars().flat_map(char::to_lowercase).eq(lower.chars())
                }
            }
            SegKind::Suffix {
                suffix,
                lower_suffix,
                ascii,
            } => {
                if self.case_sensitive {
                    s.ends_with(suffix.as_str())
                } else if *ascii {
                    if s.len() < suffix.len() {
                        false
                    } else {
                        s.get(s.len() - suffix.len()..)
                            .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix.as_str()))
                    }
                } else {
                    s.to_lowercase().ends_with(lower_suffix.as_str())
                }
            }
            SegKind::BitNfa {
                star_mask,
                init_active,
                accept_bit,
                active_tokens,
            } => {
                let mut active = *init_active;
                for c in s.chars() {
                    active =
                        seg_step_u64(active, c, *star_mask, active_tokens, self.case_sensitive);
                    if active == 0 {
                        return false;
                    }
                }
                (active & *accept_bit) != 0
            }
            SegKind::Greedy { tokens } => greedy_match(tokens, s, self.case_sensitive),
        }
    }
}

/// 单星回退贪婪匹配：无递归，字符数组占用 O(n)，最坏耗时 O(n*m)。
fn greedy_match(tokens: &[Token], s: &str, case_sensitive: bool) -> bool {
    let cs: Vec<char> = s.chars().collect();
    let n = cs.len();
    let m = tokens.len();
    let mut ti = 0usize;
    let mut si = 0usize;
    let mut star_ti: Option<usize> = None;
    let mut star_si = 0usize;

    while si < n {
        if ti < m {
            if matches!(tokens[ti], Token::Star) {
                star_ti = Some(ti);
                ti += 1;
                star_si = si;
                continue;
            }
            if token_matches(&tokens[ti], cs[si], case_sensitive) {
                ti += 1;
                si += 1;
                continue;
            }
        }
        if let Some(st) = star_ti {
            star_si += 1;
            si = star_si;
            ti = st + 1;
        } else {
            return false;
        }
    }
    while ti < m && matches!(tokens[ti], Token::Star) {
        ti += 1;
    }
    ti == m
}

#[derive(Clone, Debug, PartialEq)]
enum PatSeg {
    Globstar,
    Seg(SegmentMatcher),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FastKind {
    /// 不含 `**`：模式段数与路径段数必须相等
    NoGlobstar,
    /// 恰好为 `[**, Seg]`（如 `**/*.ts`、`**/*.json`）：专属快路径
    GlobstarSeg,
    /// 通用段级 NFA
    General,
}

#[derive(Clone, Debug, PartialEq)]
struct CompiledPattern {
    m: usize,
    segs: Vec<PatSeg>,
    /// 非末尾 `**` 的“匹配零段直接跳过”掩码（长度 m/64 + 1）
    eps_words: Vec<u64>,
    hidden: bool,
    fast: FastKind,
}

#[inline]
fn set_u64_bit(mask: &mut u64, pos: usize) {
    if pos < 64 {
        *mask |= 1u64 << pos;
    }
}

#[inline]
fn get_u64_bit(mask: u64, pos: usize) -> bool {
    pos < 64 && ((mask >> pos) & 1) != 0
}

#[inline]
fn set_bit_words(words: &mut [u64], pos: usize) {
    let w = pos >> 6;
    if w < words.len() {
        words[w] |= 1u64 << (pos & 63);
    }
}

#[inline]
fn get_bit_words(words: &[u64], pos: usize) -> bool {
    let w = pos >> 6;
    w < words.len() && ((words[w] >> (pos & 63)) & 1) != 0
}

#[inline]
fn is_zero_words(words: &[u64]) -> bool {
    words.iter().all(|&w| w == 0)
}

/// 跨段 epsilon 闭包（非末尾 `**` 可零段跳过）。
#[inline]
fn eps_closure_u64(mut cur: u64, eps_mask: u64) -> u64 {
    loop {
        let next = cur | ((cur & eps_mask) << 1);
        if next == cur {
            break;
        }
        cur = next;
    }
    cur
}

fn eps_closure_words(cur: &mut [u64], eps: &[u64]) {
    loop {
        let mut changed = false;
        let mut carry = 0u64;
        for i in 0..cur.len() {
            let src = cur[i] & eps[i];
            let moved = (src << 1) | carry;
            carry = src >> 63;
            let v = cur[i] | moved;
            if v != cur[i] {
                cur[i] = v;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
}

impl CompiledPattern {
    fn compile(p: &str, hidden: bool, case_sensitive: bool) -> Result<Option<Self>, String> {
        if p.chars().count() > 4096 {
            return Err("glob 模式过长（超过 4096 字符）".to_string());
        }

        // 斜杠归一化：`\` -> `/`，剥离开头重复的 `./`（与 JS singleExpandedPatternToRegexSource 一致）
        let replaced;
        let mut norm: &str = p;
        if norm.contains('\\') {
            replaced = norm.replace('\\', "/");
            norm = replaced.as_str();
        }
        while let Some(rest) = norm.strip_prefix("./") {
            norm = rest;
        }
        if norm.is_empty() {
            return Ok(None); // 空模式正则 `^$`，不匹配任何非空相对路径
        }

        let mut parts: Vec<&str> = norm.split('/').collect();
        while parts.len() > 1 && parts[parts.len() - 1].is_empty() {
            parts.pop();
        }
        let slice: &[&str] = if !parts.is_empty() && parts[0].is_empty() {
            &parts[1..]
        } else {
            &parts[..]
        };
        if slice.is_empty() {
            return Ok(None);
        }

        let mut segs = Vec::with_capacity(slice.len());
        for &seg in slice {
            if seg == "**" {
                segs.push(PatSeg::Globstar);
            } else {
                segs.push(PatSeg::Seg(SegmentMatcher::compile(
                    seg,
                    hidden,
                    case_sensitive,
                )?));
            }
        }

        let m = segs.len();
        let words = m / 64 + 1;
        if words > MAX_PATTERN_WORDS {
            return Err("glob 模式段数过多".to_string());
        }

        let mut eps_words = vec![0u64; words];
        for (q, ps) in segs.iter().enumerate().take(m.saturating_sub(1)) {
            // 仅非末尾 `**` 允许零段 epsilon 跳过
            if matches!(ps, PatSeg::Globstar) {
                eps_words[q >> 6] |= 1u64 << (q & 63);
            }
        }

        let has_globstar = segs.iter().any(|s| matches!(s, PatSeg::Globstar));
        let fast = if !has_globstar {
            FastKind::NoGlobstar
        } else if m == 2 && matches!(segs[0], PatSeg::Globstar) && matches!(segs[1], PatSeg::Seg(_))
        {
            FastKind::GlobstarSeg
        } else {
            FastKind::General
        };

        Ok(Some(CompiledPattern {
            m,
            segs,
            eps_words,
            hidden,
            fast,
        }))
    }

    /// `**` 消费单个路径段的条件：非空，且未开启 hidden 时不能以 `.` 开头
    #[inline]
    fn globstar_seg_ok(&self, s: &str) -> bool {
        !s.is_empty() && (self.hidden || !s.starts_with('.'))
    }

    #[inline]
    fn seg_at(&self, q: usize) -> Option<&SegmentMatcher> {
        match &self.segs[q] {
            PatSeg::Seg(sm) => Some(sm),
            PatSeg::Globstar => None,
        }
    }

    /// 消费一个路径段后的原始目标状态集（未做 epsilon 闭包），单字位图专用（m < 64）
    #[inline]
    fn raw_step_u64(&self, cur: u64, seg_str: &str) -> u64 {
        let m = self.m;
        let mut next_raw = 0u64;
        let mut bits = cur;
        while bits != 0 {
            let q = bits.trailing_zeros() as usize;
            bits &= bits - 1;
            if q >= m {
                continue;
            }
            match &self.segs[q] {
                PatSeg::Seg(sm) => {
                    if sm.matches(seg_str) {
                        set_u64_bit(&mut next_raw, q + 1);
                    }
                }
                PatSeg::Globstar => {
                    if self.globstar_seg_ok(seg_str) {
                        set_u64_bit(&mut next_raw, q);
                        if q == m - 1 {
                            set_u64_bit(&mut next_raw, m);
                        }
                    }
                }
            }
        }
        next_raw
    }

    #[inline]
    fn step_u64(&self, cur: u64, seg_str: &str) -> u64 {
        let raw = self.raw_step_u64(cur, seg_str);
        eps_closure_u64(raw, self.eps_words[0])
    }

    fn raw_step_words(&self, cur: &[u64], next_raw: &mut [u64], seg_str: &str) {
        for w in next_raw.iter_mut() {
            *w = 0;
        }
        let m = self.m;
        for (wi, &word) in cur.iter().enumerate() {
            let mut bits = word;
            while bits != 0 {
                let q = wi * 64 + bits.trailing_zeros() as usize;
                bits &= bits - 1;
                if q >= m {
                    continue;
                }
                match &self.segs[q] {
                    PatSeg::Seg(sm) => {
                        if sm.matches(seg_str) {
                            set_bit_words(next_raw, q + 1);
                        }
                    }
                    PatSeg::Globstar => {
                        if self.globstar_seg_ok(seg_str) {
                            set_bit_words(next_raw, q);
                            if q == m - 1 {
                                set_bit_words(next_raw, m);
                            }
                        }
                    }
                }
            }
        }
    }

    fn test_norm(&self, norm: &str) -> bool {
        match self.fast {
            FastKind::NoGlobstar => {
                let mut it = norm.split('/');
                for q in 0..self.m {
                    match (it.next(), self.seg_at(q)) {
                        (Some(s), Some(sm)) if sm.matches(s) => {}
                        _ => return false,
                    }
                }
                it.next().is_none()
            }
            FastKind::GlobstarSeg => {
                let (dirs, last) = match norm.rsplit_once('/') {
                    Some((d, l)) => (Some(d), l),
                    None => (None, norm),
                };
                // 先查文件名后缀（最快失败），再检查前置目录段是否均可被 `**` 跨越
                let last_ok = match self.seg_at(1) {
                    Some(sm) => sm.matches(last),
                    None => false,
                };
                if !last_ok {
                    return false;
                }
                if let Some(d) = dirs {
                    for part in d.split('/') {
                        if !self.globstar_seg_ok(part) {
                            return false;
                        }
                    }
                }
                true
            }
            FastKind::General => {
                let words = self.eps_words.len();
                if words == 1 {
                    let eps = self.eps_words[0];
                    let mut cur = eps_closure_u64(1, eps);
                    for seg_str in norm.split('/') {
                        cur = self.step_u64(cur, seg_str);
                        if cur == 0 {
                            return false;
                        }
                    }
                    get_u64_bit(cur, self.m)
                } else {
                    let mut cur = [0u64; MAX_PATTERN_WORDS];
                    let mut scratch = [0u64; MAX_PATTERN_WORDS];
                    cur[0] = 1;
                    eps_closure_words(&mut cur[..words], &self.eps_words);
                    for seg_str in norm.split('/') {
                        self.raw_step_words(&cur[..words], &mut scratch[..words], seg_str);
                        cur[..words].copy_from_slice(&scratch[..words]);
                        eps_closure_words(&mut cur[..words], &self.eps_words);
                        if is_zero_words(&cur[..words]) {
                            return false;
                        }
                    }
                    get_bit_words(&cur[..words], self.m)
                }
            }
        }
    }

    fn can_descend_norm(&self, norm: &str) -> bool {
        match self.fast {
            FastKind::NoGlobstar => {
                let mut k = 0usize;
                for seg_str in norm.split('/') {
                    if k >= self.m {
                        return false; // relative 已深于定长模式，后代更深不可能匹配
                    }
                    match self.seg_at(k) {
                        Some(sm) if sm.matches(seg_str) => {}
                        _ => return false,
                    }
                    k += 1;
                }
                k < self.m
            }
            FastKind::GlobstarSeg => {
                for part in norm.split('/') {
                    if !self.globstar_seg_ok(part) {
                        return false;
                    }
                }
                true
            }
            FastKind::General => self.can_descend_general(norm),
        }
    }

    // 存在未结束的匹配状态即可继续下钻，避免用有限字符样本误剪 Unicode 字符组。
    fn can_descend_general(&self, norm: &str) -> bool {
        let m = self.m;
        let words = self.eps_words.len();
        if words == 1 {
            let eps = self.eps_words[0];
            let mut cur = eps_closure_u64(1, eps);
            for seg_str in norm.split('/') {
                cur = self.step_u64(cur, seg_str);
                if cur == 0 {
                    return false;
                }
            }

            cur & !(1u64 << m) != 0
        } else {
            let mut cur = [0u64; MAX_PATTERN_WORDS];
            let mut tmp = [0u64; MAX_PATTERN_WORDS];
            cur[0] = 1;
            eps_closure_words(&mut cur[..words], &self.eps_words);
            for seg_str in norm.split('/') {
                self.raw_step_words(&cur[..words], &mut tmp[..words], seg_str);
                cur[..words].copy_from_slice(&tmp[..words]);
                eps_closure_words(&mut cur[..words], &self.eps_words);
                if is_zero_words(&cur[..words]) {
                    return false;
                }
            }

            cur[m >> 6] &= !(1u64 << (m & 63));
            !is_zero_words(&cur[..words])
        }
    }
}

/// 归一化候选相对路径（与 JS `compileGlob.test` 一致）：
/// `\` -> `/`，剥离开头重复的 `./`，剥离末尾 `/`；结果为空或以 `/` 开头则拒绝。
/// 已归一化的常见输入直接借用原字符串，零堆分配。
fn normalize_relative(rel: &str) -> Option<Cow<'_, str>> {
    if rel.is_empty() {
        return None;
    }
    if !rel.as_bytes().contains(&b'\\') {
        let mut s = rel;
        while let Some(rest) = s.strip_prefix("./") {
            s = rest;
        }
        s = s.trim_end_matches('/');
        if s.is_empty() || s.starts_with('/') {
            return None;
        }
        Some(Cow::Borrowed(s))
    } else {
        let replaced = rel.replace('\\', "/");
        let mut s = replaced.as_str();
        while let Some(rest) = s.strip_prefix("./") {
            s = rest;
        }
        s = s.trim_end_matches('/');
        if s.is_empty() || s.starts_with('/') {
            return None;
        }
        Some(Cow::Owned(s.to_owned()))
    }
}

/// 编译后的可复用分段 glob 匹配器（多模式之间为“或”关系，内部去重）。
#[derive(Debug)]
pub struct Matcher {
    patterns: Vec<CompiledPattern>,
}

impl Matcher {
    /// 构建匹配器。
    /// - `patterns`：已经由 JS `expandBraces` 展开后的模式串（不再二次展开花括号）。
    /// - `hidden`：是否允许通配符跨越点开头文件/目录（对应 JS `dot` / 工具参数 `hidden`）；
    ///   为 `false` 时，显式以 `.` 开头的模式段依然能匹配点文件。
    /// - `case_sensitive`：是否区分大小写（`false` 对应 JS `nocase: true`）。
    pub fn new(patterns: &[String], hidden: bool, case_sensitive: bool) -> Result<Self, String> {
        let mut compiled: Vec<CompiledPattern> = Vec::with_capacity(patterns.len());
        for p in patterns {
            if let Some(cp) = CompiledPattern::compile(p, hidden, case_sensitive)? {
                if !compiled.iter().any(|existing| existing == &cp) {
                    compiled.push(cp);
                }
            }
        }
        Ok(Matcher { patterns: compiled })
    }

    /// 测试 `/` 分隔的非空相对路径是否命中任一模式（内部兼容 `\`、`./` 前缀与末尾 `/`）。
    pub fn test(&self, relative: &str) -> bool {
        if relative.is_empty() || self.patterns.is_empty() {
            return false;
        }
        let norm = match normalize_relative(relative) {
            Some(n) => n,
            None => return false,
        };
        self.patterns.iter().any(|p| p.test_norm(&norm))
    }

    /// 判断目录 `relative` 下是否可能（精确为“存在”）匹配任一模式的子孙路径。
    /// 仅在确定任何后代都不可能匹配时才返回 `false`。
    pub fn can_descend(&self, relative: &str) -> bool {
        if relative.is_empty() || self.patterns.is_empty() {
            return false;
        }
        let norm = match normalize_relative(relative) {
            Some(n) => n,
            None => return false,
        };
        self.patterns.iter().any(|p| p.can_descend_norm(&norm))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(patterns: &[&str], hidden: bool, case_sensitive: bool) -> Matcher {
        let v: Vec<String> = patterns.iter().map(|s| s.to_string()).collect();
        Matcher::new(&v, hidden, case_sensitive).unwrap()
    }

    #[test]
    fn globstar_zero_or_more_and_star_single_level() {
        let m = build(&["**/*.ts"], false, true);
        for ok in ["a.ts", "src/a.ts", "src/deep/x/a.ts", "a-b.test.ts"] {
            assert!(m.test(ok), "应匹配 {ok}");
        }
        for bad in ["a.js", "a.ts.bak", "src/a.js", ".git/a.ts"] {
            assert!(!m.test(bad), "不应匹配 {bad}");
        }

        let s = build(&["src/*.ts"], false, true);
        assert!(s.test("src/a.ts"));
        assert!(!s.test("src/x/a.ts"));
        assert!(!s.test("other/a.ts"));

        let g = build(&["src/**/*.js"], false, true);
        assert!(g.test("src/a.js"));
        assert!(g.test("src/x/y/a.js"));
        assert!(!g.test("other/a.js"));
    }

    #[test]
    fn middle_and_trailing_globstar_boundaries() {
        let m = build(&["a/**/b"], false, true);
        for ok in ["a/b", "a/x/b", "a/x/y/b"] {
            assert!(m.test(ok), "a/**/b 应匹配 {ok}");
        }
        assert!(!m.test("x/a/b"));
        assert!(!m.test("a"));
        assert!(!m.test("a/b/c"));

        let tail = build(&["src/**"], false, true);
        assert!(tail.test("src/a"));
        assert!(tail.test("src/a/b"));
        assert!(!tail.test("src"), "末尾 ** 至少一层，src/** 不应匹配 src");
        assert!(!tail.test("src/"), "src/ 归一化为 src 后同样不匹配");
        assert!(!tail.test("src/.hidden/a"));

        let all = build(&["**"], false, true);
        assert!(all.test("a"));
        assert!(all.test("a/b/c"));
        assert!(!all.test(".git"));
    }

    #[test]
    fn hidden_dot_rules_and_explicit_dot_names() {
        assert!(!build(&["**/*.json"], false, true).test(".config/app.json"));
        assert!(build(&["**/.config/*.json"], false, true).test(".config/app.json"));
        assert!(build(&["**/.config/*.json"], false, true).test("a/.config/app.json"));
        assert!(build(&[".env*"], false, true).test(".env"));
        assert!(build(&[".env*"], false, true).test(".env.local"));
        assert!(!build(&[".env*"], false, true).test("sub/.env"));
        assert!(!build(&["*.json"], false, true).test(".foo.json"));
        assert!(build(&["*.json"], true, true).test(".foo.json"));
        assert!(build(&["**/*.ts"], true, true).test(".git/a.ts"));
        assert!(build(&["**"], true, true).test(".git/a"));

        // expandBraces(".{json,yml}") 后的结果：显式点开头
        let dot_brace = build(&[".json", ".yml"], false, true);
        assert!(dot_brace.test(".json"));
        assert!(dot_brace.test(".yml"));
        assert!(!dot_brace.test("json"));

        // [.] 并非字面点开头，未开 hidden 时仍受 (?!\.) 拦截（与 JS 一致）
        assert!(!build(&["[.]env"], false, true).test(".env"));
        assert!(build(&["[.]env"], true, true).test(".env"));
    }

    #[test]
    fn question_mark_classes_braces_literal_and_separators() {
        let q = build(&["file?.ts"], false, true);
        assert!(q.test("file1.ts"));
        assert!(!q.test("file12.ts"));
        assert!(!q.test("file/.ts"));
        assert!(!q.test("file.ts"));

        // "*.{ts,js}" 经 expandBraces 后的形态
        let brace = build(&["*.ts", "*.js"], false, true);
        assert!(brace.test("x.js"));
        assert!(brace.test("x.ts"));
        assert!(!brace.test("x.json"));

        let multi = build(
            &[
                "src/**/*.ts",
                "src/**/*.tsx",
                "test/**/*.ts",
                "test/**/*.tsx",
            ],
            false,
            true,
        );
        assert!(multi.test("test/unit/a.tsx"));
        assert!(!multi.test("lib/a.ts"));

        assert!(build(&["[ab]d.ts"], false, true).test("ad.ts"));
        assert!(!build(&["[ab]d.ts"], false, true).test("cd.ts"));
        assert!(build(&["[!ab]d.ts"], false, true).test("cd.ts"));
        assert!(!build(&["[!ab]d.ts"], false, true).test("ad.ts"));
        assert!(build(&["[^ab]d.ts"], false, true).test("cd.ts"));
        assert!(!build(&["[^ab]d.ts"], false, true).test("bd.ts"));
        assert!(build(&["[a-c]1?.ts"], false, true).test("b12.ts"));
        assert!(!build(&["[a-c]1?.ts"], false, true).test("d12.ts"));

        // 紧跟 `[` / `[!` 的 `]` 为字面量；未闭合 `[` 与空组 `[]` 按字面量处理
        assert!(build(&["[]a].ts"], false, true).test("].ts"));
        assert!(build(&["[]a].ts"], false, true).test("a.ts"));
        assert!(build(&["a[b"], false, true).test("a[b"));
        assert!(build(&["[]"], false, true).test("[]"));
        assert!(build(&["[!]"], false, true).test("[!]"));

        // 无逗号的花括号在 expandBraces 后保留为字面量，本匹配器不二次展开
        let literal_brace = build(&["{abc}"], false, true);
        assert!(literal_brace.test("{abc}"));
        assert!(!literal_brace.test("abc"));

        // 斜杠归一化
        assert!(build(&["src\\**\\*.ts"], false, true).test("src/a/b.ts"));
        assert!(build(&["src/**/*.ts"], false, true).test("src\\a\\b.ts"));
        assert!(build(&["./src/*.ts"], false, true).test("././src/a.ts/"));
        assert!(build(&["src/*.ts"], false, true).test(".\\src\\a.ts"));

        // 拒绝绝对路径与空路径；.. 段不被非点名通配跨越
        assert!(!build(&["*.ts"], false, true).test("/abs/a.ts"));
        assert!(!build(&["**/*"], false, true).test("/abs/a.ts"));
        assert!(!build(&["**/*"], false, true).test("../outside/a.ts"));
        assert!(!build(&["**/*.ts"], false, true).test(""));
        assert!(build(&["../*"], false, true).test("../a.ts"));

        // 大小写
        assert!(build(&["SRC/*.TS"], false, false).test("src/a.ts"));
        assert!(!build(&["SRC/*.TS"], false, true).test("src/a.ts"));
        assert!(build(&["[ab]D.TS"], false, false).test("Ad.ts"));
        assert!(!build(&["[ab]D.TS"], false, true).test("Ad.ts"));
    }

    #[test]
    fn character_class_range_error_and_empty_patterns() {
        let v = vec!["[z-a]".to_string()];
        assert!(Matcher::new(&v, false, true).is_err());

        let empty = Matcher::new(&[], false, true).unwrap();
        assert!(!empty.test("a.ts"));
        assert!(!empty.can_descend("src"));

        let blanks = build(&["", "./"], false, true);
        assert!(!blanks.test("a"));
    }

    #[test]
    fn can_descend_prunes_only_impossible_subtrees() {
        let m = build(&["src/*.ts"], false, true);
        assert!(m.can_descend("src"));
        assert!(!m.can_descend("src/sub"));
        assert!(!m.can_descend("src/a.ts"));
        assert!(!m.can_descend("other"));

        let g = build(&["a/**/b"], false, true);
        assert!(g.can_descend("a"));
        assert!(g.can_descend("a/x"));
        assert!(g.can_descend("a/b")); // a/b/b 同样命中 a/**/b
        assert!(!g.can_descend("x"));
        assert!(g.can_descend("a/x/c")); // a/x/c/b 可命中
        assert!(g.test("a/x/c/b"));

        let tail = build(&["src/**"], false, true);
        assert!(tail.can_descend("src"));
        assert!(tail.can_descend("src/a"));
        assert!(
            !tail.can_descend("src/.git"),
            "src/** 不可跨 .git，其后代全部无望"
        );
        assert!(build(&["src/**"], true, true).can_descend("src/.git"));

        let ts = build(&["**/*.ts"], false, true);
        assert!(ts.can_descend("src"));
        assert!(ts.can_descend("src/deep"));
        assert!(!ts.can_descend(".git"));
        assert!(!ts.can_descend("src/.git"));
        assert!(build(&["**/*.ts"], true, true).can_descend(".git"));

        // 通配目录显式点名豁免隐藏规则后的下钻
        let dot = build(&[".config/*.json"], false, true);
        assert!(dot.can_descend(".config"));
        assert!(dot.test(".config/app.json"));
        assert!(!dot.can_descend(".config/sub"));
        assert!(!dot.can_descend("other"));

        // 中间多段通配混合下钻
        let mix = build(&["src/**/test/*.ts"], false, true);
        assert!(mix.can_descend("src"));
        assert!(mix.can_descend("src/a/b"));
        assert!(mix.can_descend("src/test"));
        assert!(mix.test("src/test/a.ts"));
        // 中间含 ** 时，已匹配的目录仍可被 ** 吸收作为更深层 test/*.ts 的前缀
        assert!(mix.can_descend("src/test/a.ts"));
        assert!(!mix.can_descend("lib"));
    }

    #[test]
    fn can_descend_never_misses_existing_descendants_exhaustive() {
        // 对一组代表性模式与前缀，枚举后代候选树（深度 1..=3），
        // 严格验证：只要存在任一匹配后代，can_descend 必为 true。
        let pattern_sets: Vec<Vec<&str>> = vec![
            vec!["**/*.ts"],
            vec!["a/**/b"],
            vec!["src/**"],
            vec!["**/b"],
            vec!["src/*/*.ts"],
            vec!["{x}"], // 字面量 {x}
            vec!["a/**/b/**/c"],
            vec![".git/**"],
            vec!["**/.git/*"],
            vec!["*/a/*b?/*.ts"],
            vec!["**/*.ts", "src/*.js"],
        ];
        let pool = [
            "a", "b", "c", "src", "x", "x.ts", "a.js", ".git", ".config", ".a.ts", "ab.ts",
        ];
        let dirs = [
            "a", "src", "a/b", "a/x", ".git", "src/a", ".git/x", "b", "src/test", "x",
        ];

        for pats in pattern_sets {
            for &hidden in &[false, true] {
                for &cs in &[true, false] {
                    let m = build(&pats, hidden, cs);
                    for &d in &dirs {
                        let descend = m.can_descend(d);
                        // 枚举 1 层与 2 层后代
                        for &s1 in &pool {
                            let p1 = format!("{d}/{s1}");
                            if m.test(&p1) {
                                assert!(descend, "模式 {pats:?} 在 {d} 下存在匹配后代 {p1}，can_descend 不应为 false");
                            }
                            for &s2 in &pool {
                                let p2 = format!("{p1}/{s2}");
                                if m.test(&p2) {
                                    assert!(descend, "模式 {pats:?} 在 {d} 下存在匹配后代 {p2}，can_descend 不应为 false");
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn multiword_and_deep_nfa_patterns() {
        // 构造超过 64 个模式段的含 ** 模式，走多字位图 General 路径
        let pat = format!("{}**/target/{}", "a/".repeat(70), "*.rs");
        let v = vec![pat];
        let m = Matcher::new(&v, false, true).unwrap();

        let base = "a/".repeat(70);
        assert!(m.test(&format!("{base}x/y/target/lib.rs")));
        assert!(m.test(&format!("{base}target/lib.rs")));
        assert!(m.test(&format!("a/{base}target/lib.rs"))); // 多出的 a 目录可被 ** 吸收
        assert!(!m.test(&format!("{base}x/y/src/lib.rs")));
        assert!(!m.test(&format!("b/{}target/lib.rs", "a/".repeat(69)))); // 首段非 a 无法匹配

        assert!(m.can_descend(&format!("{base}x/y")));
        assert!(m.can_descend(&format!("{base}x/y/target")));
        assert!(m.can_descend(&format!("{base}x/y/src"))); // 后代 {base}x/y/src/target/*.rs 仍可命中
        assert!(!m.can_descend(&format!("{}x", "a/".repeat(69)))); // 前 70 段字面量 a 尚未走完即偏离
        assert!(m.can_descend(&base[..base.len() - 1])); // 去掉末尾斜杠的 70 层 a 前缀

        // 无 ** 的超长定长模式（走 NoGlobstar 多段路径）
        let fixed = format!("{}end", "d/".repeat(80));
        let fm = build(&[fixed.as_str()], false, true);
        assert!(fm.test(&format!("{}end", "d/".repeat(80))));
        assert!(!fm.test(&format!("{}end/x", "d/".repeat(80))));
        assert!(fm.can_descend(&"d/".repeat(10)));
        assert!(!fm.can_descend(&format!("{}end", "d/".repeat(80))));
    }

    #[test]
    fn adversarial_long_paths_and_segments_stay_fast_and_linear() {
        // 模拟 "*.{ts,js}" 经 expandBraces 展开后的列表
        let m = build(&["**/*.ts", "**/*.js"], false, true);
        let long_path = format!("{}{}", "a/".repeat(20_000), "b".repeat(20_000));
        assert!(!m.test(&long_path));
        assert!(m.can_descend(&"a/".repeat(100)));

        let deep = format!("{}.ts", "a".repeat(50_000));
        assert!(m.test(&deep));

        // 段内多星号不匹配用例：位并行 NFA（<=63 token）与贪婪回退（>63 token）均不退化
        let bit_nfa_seg = format!("{}b", "*a".repeat(20));
        let bm = build(&[bit_nfa_seg.as_str()], false, true);
        let long_a = "a".repeat(50_000);
        assert!(!bm.test(&long_a));
        assert!(bm.test(&format!("{long_a}b")));

        let nasty_seg = format!("{}b", "*a".repeat(100));
        let nm = build(&[nasty_seg.as_str()], false, true);
        let mid_a = "a".repeat(5_000);
        assert!(!nm.test(&mid_a));
        assert!(nm.test(&format!("{mid_a}b")));

        // >63 token 的 Greedy 分支同样正确
        let long_tokens = format!("{}z", "*a".repeat(50));
        let gm = build(&[long_tokens.as_str()], false, true);
        assert!(gm.test(&format!("{}z", "a".repeat(500))));
        assert!(!gm.test(&"a".repeat(500)));
    }

    #[test]
    fn unicode_and_non_ascii_case_handling() {
        let m = build(&["文件?.txt"], false, true);
        assert!(m.test("文件1.txt"));
        assert!(!m.test("文件12.txt"));

        assert!(build(&["CAFÉ/*.RS"], false, false).test("café/main.rs"));
        assert!(!build(&["CAFÉ/*.RS"], false, true).test("café/main.rs"));
        assert!(build(&["*.CAFÉ"], false, false).test("x.café"));
        assert!(build(&["[A-Z]afé.txt"], false, false).test("café.txt"));
    }
}
