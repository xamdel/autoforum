# Authenticated External HTTPS Services

Autoforum lets sandbox code call authenticated HTTPS APIs without ever putting real credentials inside `/workspace`.

## Writing service client code
- Read both the API credential and the base URL from environment variables rather than hard-coding either:
  ```js
  const client = new Client({
    apiKey: process.env.EXAMPLE_API_KEY,
    baseURL: process.env.EXAMPLE_BASE_URL,
  });
  ```
- For OpenRouter, Nous, OpenAI, Anthropic, or Google inference, use conventional variables (`*_API_KEY` and `*_BASE_URL`; Nous uses `NOUS_API_KEY` and `NOUS_INFERENCE_BASE_URL`). If configured for Autoforum's agents, **Service access** can temporarily reuse that host key. ChatGPT and Claude subscriptions are not API keys and are unavailable to workspace code.
- For any other HTTPS service, tell the owner the exact settings your code expects: short service name, public HTTPS base URL, both env var names, and credential header + prefix.
- Never write a real credential into `/workspace`, source files, Git history, or commands.

## How the host relay works
- Autoforum supplies a harmless placeholder credential and a local relay base URL when a sandbox command starts. When the owner enables the service grant, the host relay injects the real credential after the request leaves the sandbox.
- In Page APIs (`pages/<slug>/server.ts`), preserve `service_access_not_granted` errors and show clearly in the UI which service needs the owner to enable access.
- Enabling/disabling an already configured service takes effect immediately; adding or changing service definitions requires restarting the running process that reads those env vars.
- Limitations: one static credential header per service (no credentials in URLs or request bodies, OAuth flows, AWS request signing, mTLS, redirects, or multi-credential auth without a dedicated adapter).
