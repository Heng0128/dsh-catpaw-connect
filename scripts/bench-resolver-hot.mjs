// Dev-only probe (NOT part of the package): measure the per-frame cost of the
// hot-path name resolution BEFORE (resolveToolName standalone, empty-name tail
// frames) vs AFTER (makeNameResolver + empty-name short-circuit, the I-B wiring).
import { resolveToolName, makeNameResolver } from "../lib/tool-protocol.mjs";

const TOOLS = [
  "read","write","edit","glob","grep","pwsh","read_image","web_search","web_fetch",
  "video_search","weather","advanced_search","multi_search","research","cache_search",
  "domain_search","platform_search","present","schedule_create","schedule_list",
  "schedule_view","schedule_edit","catpaw_auth_status","catpaw_login","catpaw_config",
  "catpaw_doctor","cordis_inspect_list","cordis_inspect_query","diagram_apply",
  "diagram_read","job_kill","job_list","job_output","list_agents",
  "list_subagent_models","mg_style","motion_assets","motion_audio","motion_audio_verify",
  "motion_export","motion_preview","motion_project","motion_qa","motion_render",
  "motion_sfx","motion_spec","motion_sync","motion_task","motion_voice","plugin_manager",
  "plugin_market","shotcraft_search","subagent","subagent_fork","team_task_create",
  "team_task_get","team_task_list","team_task_update","todo_write","get_goal",
  "update_goal","ask_user_question","wait_agent","workflow","working_directory",
];
const aliases = new Map();
for (const t of TOOLS) aliases.set("dsh_" + t, t);
const extra = new Map();
let remaps = 0;
const onResolve = () => { remaps += 1; };

// BEFORE: what emitNativeCallDelta did per tail frame (empty toolName).
{
  const N = 2000;
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) resolveToolName("", aliases, onResolve, extra);
  const us = ((performance.now() - t0) * 1000) / N;
  console.log(`BEFORE resolveToolName("") tail frame: ${us.toFixed(2)}us/frame (remaps=${remaps})`);
}
// AFTER: I-B wiring (emptyInert short-circuit + memoized resolver).
{
  remaps = 0;
  const r = makeNameResolver(aliases, extra, onResolve);
  console.log(`emptyInert=${r.emptyInert}`);
  const N = 2000;
  let sink;
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) {
    const rawName = "";
    const name = rawName === "" ? (r.emptyInert ? "" : r.resolve(rawName)) : r.resolve(rawName);
    sink = name; // keep the work alive; stays "" (emptyInert) so nothing resolves
  }
  const us = ((performance.now() - t0) * 1000) / N;
  console.log(`AFTER emptyInert short-circuit tail frame: ${us.toFixed(2)}us/frame (remaps=${remaps}, sink=${sink === "" ? "empty-OK" : "UNEXPECTED-" + sink})`);
}
// AFTER: non-empty resolved names through the memo (warm hits).
{
  remaps = 0;
  const r = makeNameResolver(aliases, extra, onResolve);
  const N = 2000;
  r.resolve("read"); // warm
  const t0 = performance.now();
  for (let i = 0; i < N; i += 1) r.resolve("read");
  const us = ((performance.now() - t0) * 1000) / N;
  console.log(`AFTER memoized warm name ("read" ×N): ${us.toFixed(2)}us/call (remaps=${remaps})`);
}
// Sanity: resolver ≡ standalone on a probe set (results + remap counts).
{
  const probes = ["read","dsh_read","read_file","TodoWrite","task","bash","pwd","websearch","websrach","getgoal","setgoal","cat",""," ", "x","cd"];
  const ra = makeNameResolver(aliases, extra, () => {});
  let drift = 0;
  for (const p of probes) {
    const a = resolveToolName(p, aliases, () => {}, extra);
    const b = ra.resolve(p);
    if (a !== b) { drift += 1; console.log(`DRIFT ${JSON.stringify(p)}: standalone=${a} resolver=${b}`); }
  }
  console.log(drift === 0 ? "resolver ≡ standalone on 16 probes (0 drift)" : `DRIFT COUNT ${drift}`);
}
console.log("done");
