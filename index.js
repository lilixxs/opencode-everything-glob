import { PLUGIN_ID, setup, createPlugin } from "./src/index.js";

/** OpenCode V2 默认导出：普通 { id, setup } 对象（无需依赖 @opencode/plugin）。 */
const plugin = { id: PLUGIN_ID, setup };

export default plugin;
export { plugin, setup, createPlugin, PLUGIN_ID };
export { normalizeOptions, DEFAULTS } from "./src/config.js";
export { expandBraces, globToRegExp, compileGlob, GlobPatternError } from "./src/glob.js";
export { buildEverythingQuery, computeBackendFetchCount } from "./src/query.js";
export { buildHttpSearchUrl, searchEverythingHttp } from "./src/backends/http.js";
export { buildEsArgs, normalizeEsPathLine, searchEverythingEs } from "./src/backends/es.js";
export { searchFastWalk } from "./src/walk.js";
export { loadGitignoreRules, parseGitignoreRules, isIgnoredByRules } from "./src/ignore.js";
export { filterAndFormatCandidates } from "./src/filter.js";
