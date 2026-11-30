import React from "react";
import type { RecordRow } from "./RequestHistory";

export type ActiveFetch = { ip: string; resource: string; startedAt: number };

const recentSeconds = 60;
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function peerIp(peer: string) {
  const address = /^(?:\[([^\]]+)\]|((?:\d+\.){3}\d+)):\d+$/.exec(peer);
  return (address?.[1] ?? address?.[2])?.replace(/^::ffff:(?=\d+\.)/i, "");
}

function isDeviceIp(ip: string) {
  return !ip.startsWith("127.") && ip !== "::1" && ip !== "0.0.0.0" && ip !== "::";
}

export default function ClientActivity({ running, active, records }: {
  running: boolean;
  active: ActiveFetch[];
  records: RecordRow[];
}) {
  const byIp = new Map<string, ActiveFetch[]>();
  for (const fetch of active) {
    if (!isDeviceIp(fetch.ip)) continue;
    const requests = byIp.get(fetch.ip) ?? [];
    requests.push(fetch);
    byIp.set(fetch.ip, requests);
  }
  const now = Math.floor(Date.now() / 1000);
  const recentByIp = new Map<string, RecordRow>();
  for (const record of records) {
    if (record.time < now - recentSeconds || record.time > now || record.upload <= 0
      || record.status < 200 || record.status >= 300 || record.path === "/api/v1/health"
      || (record.method !== "GET" && record.method !== "UDP")) continue;
    const ip = peerIp(record.peer);
    if (ip && isDeviceIp(ip) && !byIp.has(ip) && record.time >= (recentByIp.get(ip)?.time ?? 0)) {
      recentByIp.set(ip, record);
    }
  }
  const recent = [...recentByIp].sort((a, b) => b[1].time - a[1].time || a[0].localeCompare(b[0]));

  /* 先看正在获取的 IP，再看短请求留下的最近活动。表格沿用服务台面板、边框和主题。 */
  return (
    <>
      <section className="panel client-activity-panel" aria-labelledby="active-clients">
        <div className="panel-head">
          <h2 id="active-clients">正在获取数据 <small>{byIp.size} 个 IP</small></h2>
          {running && <span className="hint">每 2 秒刷新</span>}
        </div>
        <p className="hint">本机回环连接不计入设备 IP。TCP 隧道需启用 Proxy Protocol v2 才能识别外部来源。</p>
        {byIp.size ? (
          <div className="table-wrap" tabIndex={0} aria-label="正在获取数据的客户端">
            <table>
              <thead><tr><th scope="col">客户端 IP</th><th scope="col">正在获取的资源</th><th scope="col">开始时间</th></tr></thead>
              <tbody>{[...byIp].map(([ip, requests]) => (
                <tr key={ip}>
                  <td><code>{ip}</code>{requests.length > 1 && <small>{requests.length} 个请求</small>}</td>
                  <td>{[...new Set(requests.map(request => request.resource))].join("、")}</td>
                  <td>{clock.format(Math.min(...requests.map(request => request.startedAt)) * 1000)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p className="empty-small">{running ? "当前没有客户端正在获取数据。" : "启动服务后可查看客户端活动。"}</p>}
      </section>
      {running && (
        <section className="panel client-activity-panel" aria-labelledby="recent-clients">
          <div className="panel-head">
            <h2 id="recent-clients">最近 {recentSeconds} 秒获取过数据 <small>{recent.length} 个 IP</small></h2>
          </div>
          {recent.length ? (
            <div className="table-wrap" tabIndex={0} aria-label="最近获取过数据的客户端">
              <table>
                <thead><tr><th scope="col">客户端 IP</th><th scope="col">最近获取的资源</th><th scope="col">最近获取时间</th></tr></thead>
                <tbody>{recent.map(([ip, record]) => (
                  <tr key={ip}><td><code>{ip}</code></td><td>{record.summary || record.path}</td><td>{clock.format(record.time * 1000)}</td></tr>
                ))}</tbody>
              </table>
            </div>
          ) : <p className="empty-small">暂无已完成的客户端获取记录。</p>}
        </section>
      )}
    </>
  );
}
