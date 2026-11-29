// Workflow view (t_b9f7d656, t_5115c601): animated node diagram of how requests flow through the AI agent team.
// Pill nodes w/ step number, SVG arrow overlay w/ agent-color gradients, continuous CSS-only dash animation
// (no JS timers — animation must never be "triggered by state").
// Flows + delegation table come from the team config (GET /api/team -> theme/agents.ts getWorkflow()); colors
// always come from theme/agents.ts -> --agent-* CSS variables (never hardcoded hex).
import { Fragment, useId, useState } from "react";
import type { CSSProperties } from "react";
import { Check } from "lucide-react";
import { identity, color, subtle, getWorkflow, type Flow, type FlowNode } from "../theme/agents";
import { t } from "../i18n";

// A flow is a sequence of stages; every node of a stage links to every node of the next stage
// (this models both branches, e.g. lead -> {developer, designer}, and merges, e.g. {developer, designer} -> Claude).
// FlowNode.agent = profile id / "claude_cli"; null = the requesting user (neutral color).

/** Center of slot `i` out of `n` equal slots, as a percentage string (for arrow endpoints). */
const slot = (i: number, n: number) => `${((2 * i + 1) / (2 * n)) * 100}%`;
const nodeColor = (id: string | null) => (id === null ? "var(--text-muted)" : color(id));
const nodeSubtle = (id: string | null) => (id === null ? "transparent" : subtle(id));
const nodeName = (id: string | null) => (id === null ? t("insights.workflow.user") : identity(id).shortName);
const coordinatorName = () => identity("default").shortName;

/** Node state (spec: active / done / pending). This diagram has no live execution-status feed yet,
 *  so every real agent/tool renders "active" (the team is always available) and the user is neutral.
 *  `--done`/`--pending` styling is implemented and ready to wire up once real step-status data exists. */
type NodeState = "user" | "active" | "done" | "pending";
const nodeState = (id: string | null): NodeState => (id === null ? "user" : "active");

function Node({ n, step }: { n: FlowNode; step: number }) {
  const state = nodeState(n.agent);
  const style = { "--wf-c": nodeColor(n.agent), "--wf-c-subtle": nodeSubtle(n.agent) } as CSSProperties;
  return (
    <div className={`wf-node wf-node--${state}`} style={style} title={n.desc}>
      <span className="wf-node-step">{String(step).padStart(2, "0")}</span>
      <span className="wf-node-name">{nodeName(n.agent)}</span>
      {state === "done" && <Check className="wf-node-check" size={12} aria-hidden="true" />}
    </div>
  );
}

/** SVG arrow overlay between two adjacent stages: one line per (from-node, to-node) pair, gradient
 *  from the source agent's color to the target's. A link only "flows" (dashed + animated) when both
 *  ends are real agents — the initial User -> coordinator hop is drawn idle/solid, matching the idle arrow spec. */
function Connector({ from, to }: { from: FlowNode[]; to: FlowNode[] }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const links = from.flatMap((f, a) => to.map((t, b) => ({ a, b, src: f.agent, tgt: t.agent })));
  return (
    <svg className="wf-link" aria-hidden="true" preserveAspectRatio="none">
      <defs>
        {links.map((l, i) => (
          <Fragment key={i}>
            {/* userSpaceOnUse is required: with the default objectBoundingBox units a horizontal line
                (1 -> 1 node, y1 === y2) has a zero-height bbox, so the gradient paint is invalid and the
                line is not rendered at all (only its marker shows) - that also hid the flow animation. */}
            <linearGradient id={`${uid}g${i}`} gradientUnits="userSpaceOnUse"
              x1="0" y1={slot(l.a, from.length)} x2="100%" y2={slot(l.b, to.length)}>
              <stop offset="0%" style={{ stopColor: nodeColor(l.src) }} />
              <stop offset="100%" style={{ stopColor: nodeColor(l.tgt) }} />
            </linearGradient>
            <marker id={`${uid}m${i}`} viewBox="0 0 8 8" refX="7" refY="4"
              markerWidth="8" markerHeight="8" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 Z" style={{ fill: nodeColor(l.tgt) }} />
            </marker>
          </Fragment>
        ))}
      </defs>
      {links.map((l, i) => {
        const active = l.src !== null && l.tgt !== null;
        return (
          <line key={i}
            x1="0" y1={slot(l.a, from.length)} x2="100%" y2={slot(l.b, to.length)}
            className={`wf-flow-line${active ? " wf-flow-line--active" : ""}`}
            style={{ stroke: active ? `url(#${uid}g${i})` : "var(--border-strong)" }}
            markerEnd={`url(#${uid}m${i})`}
          />
        );
      })}
    </svg>
  );
}

function Diagram({ flow }: { flow: Flow }) {
  let step = 0;
  return (
    <div className="wf-canvas">
      <div className="wf-canvas-grid" aria-hidden="true" />
      <div className="wf-diagram">
        {flow.stages.map((stage, i) => (
          <div key={i} className="wf-stage-group">
            {i > 0 && <Connector from={flow.stages[i - 1]} to={stage} />}
            <div className="wf-stage">
              {stage.map((n, j) => { step += 1; return <Node key={j} n={n} step={step} />; })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function WorkflowView() {
  const { flows, delegation } = getWorkflow();
  const [sel, setSel] = useState(flows[0]?.key ?? "");
  const flow = flows.find((f) => f.key === sel) ?? flows[0];
  const headers = delegation.headers
    ?? [t("insights.workflow.headerNotDirect", { name: coordinatorName() }), t("insights.workflow.headerDelegates", { name: coordinatorName() })];
  return (
    <div className="stack">
      <div className="section">
        <div className="eyebrow">{t("insights.workflow.eyebrow")}</div>
        <h1 className="wf-title">{t("insights.workflow.title")}</h1>
      </div>
      {flow ? (
        <section className="section">
          <div className="wf-tabs-row">
            <div className="segmented" role="group" aria-label={t("insights.workflow.chooseFlow")}>
              {flows.map((f) => (
                <button key={f.key} type="button" aria-pressed={f.key === flow.key} onClick={() => setSel(f.key)}>{f.label}</button>
              ))}
            </div>
          </div>
          <div className="card wf-card">
            <h2 className="wf-flow-title">{flow.title}</h2>
            {/* key: remount per tab so gradient/marker ids and the CSS dash animation start fresh on every switch */}
            <Diagram key={flow.key} flow={flow} />
          </div>
        </section>
      ) : (
        <section className="section">
          <div className="card wf-card">
            <p className="secondary">{t("insights.workflow.emptyBefore")}<code>workflow.flows</code>{t("insights.workflow.emptyAfter")}</p>
          </div>
        </section>
      )}
      {delegation.rows.length > 0 && (
        <section className="section">
          <div className="eyebrow">{t("insights.workflow.delegation")}</div>
          <div className="card wf-card">
            <div className="wf-table-wrap">
              <table className="wf-table">
                <thead><tr><th>{headers[0]}</th><th>{headers[1]}</th></tr></thead>
                <tbody>{delegation.rows.map(([task, who], i) => <tr key={i}><td>{task}</td><td>{who}</td></tr>)}</tbody>
              </table>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
