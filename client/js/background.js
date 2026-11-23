//
// 
// 
// 
// 


// Click the extension icon to toggle the sidebar
//
//
chrome.action.onClicked.addListener((tab) => {
  try {
    chrome.tabs.sendMessage(tab.id, { action: "toggleSidebar" }, response => {

      // Silently handle connection errors (no content script on this tab)
      void chrome.runtime.lastError;
    });
  } catch (e) {
    // console.log("Error handled:", e.message);
  }
});




// Gmail token keep-alive. MUST live here, not in a sidebar page's setInterval:
// the sidebar's Startup page is torn down whenever the user navigates to another
// page or closes the panel, silently killing any page-scoped timer. This alarm
// survives that (and wakes a suspended service worker back up), so the token
// gets refreshed on schedule no matter what the user is doing (2026-08-11).
const GMAIL_REFRESH_ALARM = 'leedz_gmail_refresh';

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(GMAIL_REFRESH_ALARM, { periodInMinutes: 15 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(GMAIL_REFRESH_ALARM, { periodInMinutes: 15 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== GMAIL_REFRESH_ALARM) return;

  // Non-interactive: if Gmail was never authorized (or consent was revoked),
  // this fails quietly with no popup and no user-visible error - nothing to do.
  chrome.identity.getAuthToken({ interactive: false }, async (token) => {
    if (chrome.runtime.lastError || !token) return;

    try {
      const configResp = await fetch(chrome.runtime.getURL('leedz_config.json'));
      const config = await configResp.json();
      const host = config?.mcp?.defaultHost;
      const port = config?.mcp?.defaultPort;
      if (!host || !port) return;

      await fetch(`http://${host}:${port}/gmail-authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });
    } catch (e) {
      // MCP server offline - next alarm tick (15 min) will retry.
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  
  //
  // Get the current tab URL
  //
  if (message.type === 'leedz_get_tab_url') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      sendResponse({ url: tabs[0]?.url || null, tabId: tabs[0]?.id || null });
    });
    return true; // Keep the message channel open for async response
  }

  //
  // Handle LLM requests to avoid CORS issues
  //
  if (message.type === 'leedz_llm_request') {
    const { request } = message;

    // TIMEOUT (2026-08-17, "hanging forever" fix): a stalled provider
    // connection left the sidebar spinner spinning with no error and no way
    // out. 90s covers a slow model; past that the user gets a real error toast.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 90000);

    const t0 = Date.now();
    // console.log('[Leedz-timing] background fetch START', new Date().toISOString(), request.url);

    fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: abort.signal
    })
    .finally(() => clearTimeout(timer))
    .then(response => {
      // console.log('[Leedz-timing] background fetch DONE in', Date.now() - t0, 'ms, status', response.status);
      if (response.ok) {
        return response.json().then(data => {
          sendResponse({ ok: true, data: data });
        });
      } else {
        // Forward the API error body - the sidebar builds the user-facing
        // toast from it (invalid key vs model-not-found vs rate limit).
        response.text()
          .then(errorBody => {
            let apiError = null;
            try { apiError = JSON.parse(errorBody)?.error || null; } catch (e) { /* body not JSON */ }
            console.error(`[LLM] ${response.status} ${apiError?.type || response.statusText}: ${apiError?.message || String(errorBody).slice(0, 200)}`);
            sendResponse({ ok: false, status: response.status, statusText: response.statusText, error: apiError });
          })
          .catch(() => {
            console.error(`[LLM] ${response.status} ${response.statusText}`);
            sendResponse({ ok: false, status: response.status, statusText: response.statusText });
          });
      }
    })
    .catch(error => {
      const msg = error.name === 'AbortError'
        ? 'LLM request timed out after 90s (provider not responding)'
        : error.message;
      console.error('[LLM] fetch failed:', msg);
      sendResponse({ ok: false, error: msg });
    });

    return true;
  }

  //
  // Handle MCP (gmail) requests to bypass Local Network Access restrictions
  // on the sidebar iframe. The background worker is allowed to reach 127.0.0.1.
  //
  if (message.type === 'leedz_mcp_request') {
    const { url, method, body } = message.request;
    fetch(url, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body != null ? JSON.stringify(body) : undefined
    })
    .then(async (response) => {
      let data = null;
      try { data = await response.json(); } catch (e) { data = null; }
      sendResponse({ ok: response.ok, status: response.status, data });
    })
    .catch((error) => {
      sendResponse({ ok: false, error: error.message });
    });

    return true;
  }

});


