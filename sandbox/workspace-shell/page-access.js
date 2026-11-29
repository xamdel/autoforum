// Loaded before project code. A suspended tab can resume directly inside a Page event handler.
(() => {
  const send = window.fetch.bind(window);
  function ready(method) {
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.close();
        reject(new Error("This Page is temporarily unavailable."));
      }, 60_000);
      channel.port1.onmessage = event => {
        clearTimeout(timer);
        channel.port1.close();
        if (event.data === true) resolve();
        else reject(new Error("This Page is unavailable."));
      };
      const write = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
      parent.postMessage(write ? "autoforum-page-write" : "autoforum-page-request", "*", [channel.port2]);
    });
  }

  window.fetch = async (input, options) => {
    await ready(options?.method ?? (input instanceof Request ? input.method : "GET"));
    const response = await send(input, options);
    const access = response.headers.get("x-autoforum-page-access");
    if (access) parent.postMessage(access === "denied" ? "autoforum-page-access-denied" : "autoforum-page-expired", "*");
    if (response.status === 403 && response.headers.get("content-type")?.includes("application/json")) {
      const result = await response.clone().json().catch(() => null);
      if (result?.error === "service_access_not_granted") {
        window.dispatchEvent(new Event("autoforum-service-unavailable"));
      }
    }
    return response;
  };
})();
