import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

declare global {
  interface Window {
    __LOCAL_CODER_STANDALONE__?: boolean;
  }
}

export interface HostCapabilities {
  isStandalone: boolean;
  canMessage: boolean;
  canUpdateModelContext: boolean;
  canOpenLinks: boolean;
  canOpenAuxFile: boolean;
}

export interface TransportAdapter {
  mode: 'mcp-app' | 'standalone';
  connect(callbacks: {
    onToolResult?: (data: any) => void;
    onJobEvent?: (payload: any) => void;
  }): Promise<void>;
  callTool<T = any>(name: string, args?: Record<string, any>): Promise<T>;
  getCapabilities(): HostCapabilities;
  openLink(url: string): Promise<void>;
  openFile(absPath: string): Promise<boolean>;
  sendMessageToHost(text: string): Promise<boolean>;
  updateHostContext(label: string, text: string): Promise<boolean>;
}

function getCsrfToken(): string {
  const meta = document.querySelector('meta[name="lc-csrf"]') as HTMLMetaElement | null;
  return meta?.content || '';
}

function parseCallResult(result: any): any {
  if (result?.isError) {
    const errText = result?.content?.[0]?.text || 'Tool call failed';
    throw new Error(errText);
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = result?.content?.[0]?.text || '';
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export function createTransport(): TransportAdapter {
  const isStandalone = Boolean(window.__LOCAL_CODER_STANDALONE__) || window.parent === window;

  if (isStandalone) {
    let es: EventSource | null = null;
    return {
      mode: 'standalone',
      async connect({ onJobEvent }) {
        if (onJobEvent) {
          es = new EventSource('/api/events');
          es.addEventListener('job', (ev) => {
            try {
              onJobEvent(JSON.parse((ev as MessageEvent).data));
            } catch {
              // Ignore malformed event
            }
          });
        }
      },
      async callTool<T = any>(name: string, args: Record<string, any> = {}): Promise<T> {
        const res = await fetch('/api/tool', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': getCsrfToken(),
          },
          body: JSON.stringify({ name, arguments: args }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (!res.ok || data?.ok === false) {
          throw new Error(data?.error || `Request failed (${res.status})`);
        }
        return data as T;
      },
      getCapabilities(): HostCapabilities {
        return {
          isStandalone: true,
          canMessage: false,
          canUpdateModelContext: false,
          canOpenLinks: true,
          canOpenAuxFile: false,
        };
      },
      async openLink(url: string) {
        if (/^https?:\/\//i.test(url)) {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      },
      async openFile() {
        return false;
      },
      async sendMessageToHost() {
        return false;
      },
      async updateHostContext() {
        return false;
      },
    };
  }

  // Official Antigravity MCP App mode (SEP-1865)
  const app = new App({ name: 'Local Coder', version: '0.2.0' }, {});
  let connected = false;

  const applyContext = (ctx: any) => {
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  return {
    mode: 'mcp-app',
    async connect({ onToolResult }) {
      app.ontoolresult = (result: any) => {
        if (onToolResult) {
          try {
            onToolResult(parseCallResult(result));
          } catch {
            // Ignore malformed initial payload
          }
        }
      };
      app.onhostcontextchanged = (ctx: any) => applyContext(ctx);
      await app.connect();
      connected = true;
      applyContext(app.getHostContext());
    },
    async callTool<T = any>(name: string, args: Record<string, any> = {}): Promise<T> {
      const res = await app.callServerTool({ name, arguments: args });
      return parseCallResult(res) as T;
    },
    getCapabilities(): HostCapabilities {
      const hostCaps: any = connected ? app.getHostCapabilities() || {} : {};
      return {
        isStandalone: false,
        canMessage: Boolean(hostCaps.message),
        canUpdateModelContext: Boolean(hostCaps.updateModelContext),
        canOpenLinks: Boolean(hostCaps.openLinks),
        canOpenAuxFile: true,
      };
    },
    async openLink(url: string) {
      if (!/^https?:\/\//i.test(url)) return;
      await app.openLink({ url });
    },
    async openFile(absPath: string) {
      try {
        const uri = absPath.startsWith('file://') ? absPath : `file://${absPath}`;
        const res: any = await (app as any).request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri },
          },
          { parse: (v: any) => v }
        );
        return !res?.isError;
      } catch {
        return false;
      }
    },
    async sendMessageToHost(text: string) {
      try {
        await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        return true;
      } catch {
        return false;
      }
    },
    async updateHostContext(label: string, text: string) {
      try {
        await app.updateModelContext({
          content: [
            {
              type: 'text',
              text,
              _meta: { 'com.google.antigravity/ui': { label } },
            } as any,
          ],
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
