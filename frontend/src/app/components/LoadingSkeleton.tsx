import type { CSSProperties } from "react";

type SkeletonKind = "page" | "cards" | "products" | "cart" | "profile" | "table" | "admin";

export function SkeletonBlock({ style, className = "" }: { style?: CSSProperties; className?: string }) {
  return <span aria-hidden="true" className={`rh-skeleton ${className}`} style={style} />;
}

function ProductCards() {
  return <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,230px),1fr))", gap: 20, width: "100%" }}>
    {Array.from({ length: 6 }, (_, index) => <div key={index} style={{ overflow: "hidden", border: "1px solid rgba(45,80,22,.1)", borderRadius: 18, background: "#FFFEFA" }}>
      <SkeletonBlock style={{ display: "block", height: 190, borderRadius: 0 }} />
      <div style={{ display: "grid", gap: 11, padding: 16 }}>
        <SkeletonBlock style={{ width: "72%", height: 16 }} />
        <SkeletonBlock style={{ width: "46%", height: 12 }} />
        <SkeletonBlock style={{ width: "58%", height: 17, marginTop: 5 }} />
        <SkeletonBlock style={{ width: "100%", height: 38, marginTop: 3, borderRadius: 24 }} />
      </div>
    </div>)}
  </div>;
}

function TableRows() {
  return <div style={{ display: "grid", gap: 10, width: "100%" }}>
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.1fr) minmax(0,1.7fr) minmax(0,.8fr) minmax(0,.8fr)", gap: 12, padding: "13px 15px", borderRadius: 10, background: "rgba(45,80,22,.055)" }}>
      {["24%", "38%", "64%", "50%"].map((width, index) => <SkeletonBlock key={index} style={{ width, height: 11 }} />)}
    </div>
    {Array.from({ length: 6 }, (_, index) => <div key={index} style={{ display: "grid", gridTemplateColumns: "minmax(0,1.1fr) minmax(0,1.7fr) minmax(0,.8fr) minmax(0,.8fr)", alignItems: "center", gap: 12, padding: "17px 15px", border: "1px solid rgba(45,80,22,.075)", borderRadius: 11, background: "#FFFEFA" }}>
      {["78%", "62%", "70%", "46%"].map((width, column) => <SkeletonBlock key={column} style={{ width, height: column === 1 ? 14 : 12 }} />)}
    </div>)}
  </div>;
}

export function LoadingSkeleton({ kind = "page", label = "Loading content", style }: { kind?: SkeletonKind; label?: string; style?: CSSProperties }) {
  return <div role="status" aria-label={label} style={{ width: "100%", boxSizing: "border-box", ...style }}>
    <span style={{ display: "block", marginBottom: 12, color: "#68775B", fontSize: ".8rem", fontWeight: 600, textAlign: "center" }}>{label}</span>
    {kind === "products" || kind === "cards" ? <ProductCards /> : kind === "table" ? <TableRows /> : kind === "admin" ? <div style={{ display: "grid", gridTemplateColumns: "minmax(180px,240px) minmax(0,1fr)", gap: 26, width: "100%" }}>
      <div style={{ display: "grid", alignContent: "start", gap: 12, padding: 18, border: "1px solid rgba(45,80,22,.1)", borderRadius: 16, background: "#FFFEFA" }}>
        <SkeletonBlock style={{ width: "64%", height: 22, marginBottom: 12 }} />
        {Array.from({ length: 7 }, (_, index) => <SkeletonBlock key={index} style={{ width: `${70 + (index % 3) * 8}%`, height: 34, borderRadius: 8 }} />)}
      </div>
      <div style={{ display: "grid", alignContent: "start", gap: 16 }}>
        <SkeletonBlock style={{ width: "36%", height: 30 }} />
        <SkeletonBlock style={{ width: "60%", height: 14 }} />
        <TableRows />
      </div>
    </div> : kind === "cart" ? <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.5fr) minmax(240px,.7fr)", alignItems: "start", gap: 24, width: "100%" }}>
      <div style={{ display: "grid", gap: 12 }}>{Array.from({ length: 4 }, (_, index) => <div key={index} style={{ display: "flex", alignItems: "center", gap: 15, padding: 15, border: "1px solid rgba(45,80,22,.1)", borderRadius: 14, background: "#FFFEFA" }}><SkeletonBlock style={{ flex: "0 0 72px", height: 72 }} /><div style={{ display: "grid", flex: 1, gap: 10 }}><SkeletonBlock style={{ width: "55%", height: 15 }} /><SkeletonBlock style={{ width: "31%", height: 12 }} /></div><SkeletonBlock style={{ width: 65, height: 28, borderRadius: 20 }} /></div>)}</div>
      <div style={{ display: "grid", gap: 13, padding: 20, border: "1px solid rgba(45,80,22,.1)", borderRadius: 16, background: "#FFFEFA" }}><SkeletonBlock style={{ width: "58%", height: 20 }} /><SkeletonBlock style={{ width: "100%", height: 12 }} /><SkeletonBlock style={{ width: "76%", height: 12 }} /><SkeletonBlock style={{ width: "100%", height: 1, margin: "7px 0" }} /><SkeletonBlock style={{ width: "68%", height: 18 }} /><SkeletonBlock style={{ width: "100%", height: 42, borderRadius: 24, marginTop: 6 }} /></div>
    </div> : <div style={{ display: "grid", gap: 18, width: "100%" }}>
      <div style={{ display: "grid", gap: 10 }}><SkeletonBlock style={{ width: "38%", height: 30 }} /><SkeletonBlock style={{ width: "58%", height: 13 }} /></div>
      {kind === "profile" ? <div style={{ display: "grid", gridTemplateColumns: "minmax(180px,.65fr) minmax(0,1.5fr)", gap: 20 }}><SkeletonBlock style={{ height: 230, borderRadius: 16 }} /><div style={{ display: "grid", gap: 12 }}><SkeletonBlock style={{ height: 58 }} /><SkeletonBlock style={{ height: 58 }} /><SkeletonBlock style={{ height: 100 }} /></div></div> : <><SkeletonBlock style={{ width: "100%", height: 180, borderRadius: 16 }} /><div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,220px),1fr))", gap: 16 }}><SkeletonBlock style={{ height: 142 }} /><SkeletonBlock style={{ height: 142 }} /><SkeletonBlock style={{ height: 142 }} /></div></>}
    </div>}
  </div>;
}
