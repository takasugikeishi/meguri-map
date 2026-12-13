// 担当D（入口サーバー）が無い間の見本。POST /api/plan の SSE と同じ出来事の並び（start → progress → tool → plan → done）を、
// 時間をあけて流す。見本は題材の違う2件（plan-a: カプセルトイ巡り、plan-b: 雨の日の屋内巡り）。名前・出典は架空。
const wait = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); }, { once: true });
});

export async function loadMockPlan(which = "a") {
  const r = await fetch(new URL(`./plan-${which === "b" ? "b" : "a"}.json`, import.meta.url));
  return r.json();
}
// 依頼の文で見本を選ぶ（雨・屋内・室内 → b、それ以外 → a）
const pick = (request) => (/雨|屋内|室内/.test(request || "") ? "b" : "a");

export async function* mockPlanStream(request, signal) {
  const plan = await loadMockPlan(pick(request));
  const id = plan.id;
  yield ["start", { id, request, origin: plan.origin, depart_at: plan.depart_at, revision: 1 }];
  yield ["progress", { stage: "research" }];
  for (const s of plan.stops.slice(0, 4)) {
    await wait(450, signal);
    yield ["tool", { name: "WebFetch", what: s.evidence[0]?.url || "https://example.com/search?q=" + encodeURIComponent(s.name) }];
  }
  await wait(600, signal);
  yield ["progress", { stage: "judge" }];
  await wait(700, signal);
  yield ["progress", { stage: "route" }];
  await wait(500, signal);
  yield ["plan", { plan: { ...plan, request, updated_at: new Date().toISOString() } }];
  yield ["done", { id, error: null }];
}
