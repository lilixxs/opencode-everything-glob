mod ipc;
mod matcher;

use matcher::Matcher;
use serde::Deserialize;
use std::collections::HashSet;
use std::fs;
mod windows;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc, Mutex,
};
use windows::{open_directory, Directory};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    root: PathBuf,
    patterns: Vec<String>,
    hidden: bool,
    case_sensitive: bool,
    exclude_dirs: Vec<String>,
    max_depth: usize,
    limit: usize,
    rules: Vec<Rule>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    patterns: Vec<String>,
    negated: bool,
    dir_only: bool,
}

fn key(name: &str) -> String {
    name.to_lowercase()
}

fn scan(req: Request, mut out: impl Write + Send) -> Result<(), Box<dyn std::error::Error>> {
    if !req.root.is_absolute()
        || !(1..=100_000).contains(&req.limit)
        || !(1..=1024).contains(&req.max_depth)
        || !(1..=256).contains(&req.patterns.len())
        || req.rules.len() > 4096
    {
        return Err("invalid request bounds".into());
    }
    let matcher = Matcher::new(&req.patterns, req.hidden, req.case_sensitive)?;
    let excluded: HashSet<_> = req.exclude_dirs.iter().map(|s| key(s)).collect();
    let mut rules = Vec::new();
    let mut rule_bytes = 0usize;
    for rule in req.rules {
        rule_bytes += rule.patterns.iter().map(String::len).sum::<usize>();
        if rule_bytes > 256 * 1024 || rule.patterns.len() > 256 {
            return Err("ignore rules too large".into());
        }
        rules.push((
            Matcher::new(&rule.patterns, true, false)?,
            rule.dir_only,
            rule.negated,
        ));
    }
    let root = fs::canonicalize(&req.root)?;
    let initial = open_directory(&root)?;
    let _root_guard = initial.file.try_clone()?;
    let search = Search {
        root,
        matcher,
        rules,
        excluded,
        max_depth: req.max_depth,
        limit: req.limit,
        count: AtomicUsize::new(0),
        out: Mutex::new(&mut out),
    };
    let skipped = if req.limit > 1 {
        // Windows 打开目录及解析联接点开销较高。仅分派第一层子树，队列有界。
        std::thread::scope(|scope| -> io::Result<usize> {
            let (tx, rx) = mpsc::sync_channel::<(PathBuf, String)>(8);
            let inbox = std::sync::Arc::new(Mutex::new(rx));
            let mut workers = Vec::new();
            for _ in 0..4 {
                let inbox = inbox.clone();
                let search = &search;
                workers.push(std::thread::Builder::new().spawn_scoped(
                    scope,
                    move || -> io::Result<usize> {
                        let mut skipped = 0;
                        loop {
                            let job = inbox.lock().unwrap().recv();
                            let Ok((path, rel)) = job else { break };
                            if search.full() {
                                continue;
                            }
                            match open_child(&search.root, &path) {
                                Ok(child) => skipped += search.walk(child, rel, 1, None)?,
                                Err(_) => skipped += 1,
                            }
                        }
                        Ok(skipped)
                    },
                )?);
            }
            drop(inbox);
            let mut total = search.walk(initial, String::new(), 0, Some(tx))?;
            for worker in workers {
                total += worker
                    .join()
                    .map_err(|_| io::Error::other("worker failed"))??;
            }
            Ok(total)
        })?
    } else {
        search.walk(initial, String::new(), 0, None)?
    };
    let truncated = search.full();
    writeln!(out, "{{\"truncated\":{truncated},\"skipped\":{skipped}}}")?;
    out.flush()?;
    Ok(())
}

struct Search<W> {
    root: PathBuf,
    matcher: Matcher,
    rules: Vec<(Matcher, bool, bool)>,
    excluded: HashSet<String>,
    max_depth: usize,
    limit: usize,
    count: AtomicUsize,
    out: Mutex<W>,
}

impl<W: Write> Search<W> {
    fn full(&self) -> bool {
        self.count.load(Ordering::Relaxed) > self.limit
    }

    fn walk(
        &self,
        initial: Directory,
        mut rel: String,
        depth: usize,
        jobs: Option<mpsc::SyncSender<(PathBuf, String)>>,
    ) -> io::Result<usize> {
        let mut stack = vec![(initial, rel.len())];
        let excluded = &self.excluded;
        let mut skipped = 0usize;
        // 每层只保留目录迭代器和前缀长度，不收集整棵目录树。
        while let Some((dir, prefix)) = stack.last_mut() {
            if self.full() {
                break;
            }
            rel.truncate(*prefix);
            let (name, is_dir) = match dir.next_entry() {
                Ok(Some(item)) => item,
                Ok(None) => {
                    stack.pop();
                    continue;
                }
                Err(e) => {
                    skipped += 1;
                    if e.kind() != io::ErrorKind::InvalidData {
                        stack.pop();
                    }
                    continue;
                }
            };
            let name = name.as_str();
            if !excluded.is_empty() && (excluded.contains(name) || excluded.contains(&key(name))) {
                continue;
            }
            if !rel.is_empty() {
                rel.push('/');
            }
            rel.push_str(name);
            let descend =
                is_dir && depth + stack.len() <= self.max_depth && self.matcher.can_descend(&rel);
            let matched = self.matcher.test(&rel);
            if !descend && !matched {
                continue;
            }
            if self
                .rules
                .iter()
                .rev()
                .find(|(m, dir_only, _)| (!dir_only || is_dir) && m.test(&rel))
                .is_some_and(|(_, _, neg)| !neg)
            {
                continue;
            }
            if matched {
                if self.count.fetch_add(1, Ordering::Relaxed) >= self.limit {
                    break;
                }
                let mut out = self.out.lock().unwrap();
                serde_json::to_writer(&mut *out, &rel)?;
                out.write_all(b"\n")?;
            }
            if descend {
                if let Some(tx) = &jobs {
                    tx.send((self.root.join(&rel), rel.clone()))
                        .map_err(|_| io::Error::other("worker closed"))?;
                    continue;
                }
                match open_child(&self.root, &self.root.join(&rel)) {
                    Ok(child) => stack.push((child, rel.len())),
                    Err(_) => skipped += 1,
                }
            }
        }
        Ok(skipped)
    }
}

fn open_child(root: &Path, path: &Path) -> io::Result<Directory> {
    if !path.starts_with(root) || path == root {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    open_directory(path)
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Input {
    Index {
        root: PathBuf,
        limit: usize,
        ipc: ipc::Query,
    },
    Walk(Request),
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    const MAX: u64 = 4 * 1024 * 1024;
    let mut input = io::stdin().lock();
    let mut out = BufWriter::new(io::stdout());
    loop {
        let mut buf = Vec::new();
        if input.by_ref().take(MAX + 1).read_until(b'\n', &mut buf)? == 0 {
            return Ok(());
        }
        if buf.len() as u64 > MAX {
            return Err("request too large".into());
        }
        let req = serde_json::from_slice(&buf)?;
        drop(buf);
        match req {
            Input::Walk(req) => scan(req, &mut out)?,
            Input::Index { root, limit, ipc } => {
                if !root.is_absolute() || !(1..=20000).contains(&limit) {
                    return Err("invalid index request".into());
                }
                let offset = ipc.offset as usize;
                let bytes = ipc::search(ipc, limit as u32)?;
                // 原始记录数包含驱动器和不合规名称，下一页从实际消费的位置继续。
                let mut skipped = u32::from_le_bytes(bytes[20..24].try_into()?) as usize;
                let truncated = ipc::visit(&bytes, limit, offset, |dir, name, _| {
                    let full = Path::new(dir).join(name);
                    let Ok(rel) = full.strip_prefix(&root) else {
                        return Ok(());
                    };
                    if !rel
                        .components()
                        .all(|c| matches!(c, std::path::Component::Normal(_)))
                    {
                        return Ok(());
                    }
                    skipped -= 1;
                    serde_json::to_writer(&mut out, &rel.to_string_lossy().replace('\\', "/"))?;
                    out.write_all(b"\n")
                })?;
                writeln!(out, "{{\"truncated\":{truncated},\"skipped\":{skipped}}}")?;
                out.flush()?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> Request {
        Request {
            root: std::env::current_dir().unwrap().join("src"),
            patterns: vec!["**/*.rs".into()],
            hidden: false,
            case_sensitive: true,
            exclude_dirs: vec![],
            max_depth: 64,
            limit: 100,
            rules: vec![],
        }
    }

    #[test]
    fn stream_and_limit() {
        let mut req = request();
        req.limit = 1;
        let mut buf = vec![];
        scan(req, &mut buf).unwrap();
        let output = String::from_utf8(buf).unwrap();
        let mut lines = output.lines();
        let path: String = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert!(path.ends_with(".rs"));
        assert_eq!(lines.next(), Some(r#"{"truncated":true,"skipped":0}"#));
        assert!(lines.next().is_none());
    }

    #[test]
    fn reject_invalid_input() {
        let mut req = request();
        req.root = PathBuf::from("..");
        assert!(scan(req, io::sink()).is_err());
        let mut req = request();
        req.limit = 100_001;
        assert!(scan(req, io::sink()).is_err());
        let mut req = request();
        req.max_depth = 1025;
        assert!(scan(req, io::sink()).is_err());
    }
}
