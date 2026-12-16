// Browser transport for window.desk: the token comes from the URL fragment and is removed from the address bar.
(() => {
  window.agentDeskWeb = true;
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (location.hash) history.replaceState(null, "", location.pathname);
  window.desk = async (action, payload = {}) => {
    if (!token) throw new Error("请使用带令牌的完整地址重新打开 AgentDesk");
    if (action === "chooseFolder") {
      const path = window.prompt("请输入服务所在主机上的项目绝对路径")?.trim();
      if (path && !path.startsWith("/")) throw new Error("请输入绝对路径");
      return path || "";
    }
    if (action === "copyText") return navigator.clipboard.writeText(payload.text);
    if (action === "loginAccount") throw new Error("网页端请复制登录命令，在服务主机的 AgentDesk 目录运行。");
    const r = await fetch("/api", { method: "POST", mode: "same-origin", credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ action, payload }) });
    if (r.status === 401) throw new Error("令牌无效，请重新打开完整地址");
    if (!r.ok) throw new Error("请求失败，请检查输入和服务配置");
    return (await r.json()).result;
  };
})();
