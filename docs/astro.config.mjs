// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// https://astro.build/config
export default defineConfig({
  site: 'https://oppidi.github.io',
  base: '/DNS-Worker',
  vite: {
    cacheDir: './.vite-cache',
  },
  integrations: [
    starlight({
      title: 'DNS Worker',
      description: 'Privacy-focused Protective DNS (domain-blocking system) supporting DoH, DoT, DoQ, Cloudflare Workers Edge, and standalone Serverfull deployment.',
      favicon: '/favicon.svg?v=2',
      logo: {
        src: './src/assets/logo.svg',
      },
      components: {
        Head: './src/components/Head.astro',
        Header: './src/components/Header.astro',
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/Oppidi/DNS-Worker'
        }
      ],
      defaultLocale: 'root',
      locales: {
        root: {
          label: 'English',
          lang: 'en',
        },
        'zh-cn': {
          label: '简体中文',
          lang: 'zh-CN',
        },
        'zh-tw': {
          label: '正體中文',
          lang: 'zh-TW',
        },
      },
      head: [
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            sizes: '48x48',
            href: '/DNS-Worker/favicon.ico?v=2'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            type: 'image/png',
            sizes: '32x32',
            href: '/DNS-Worker/favicon-32.png?v=2'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'icon',
            type: 'image/svg+xml',
            href: '/DNS-Worker/favicon.svg?v=2'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'apple-touch-icon',
            href: '/DNS-Worker/apple-touch-icon.png?v=2'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'preconnect',
            href: 'https://fonts.googleapis.com'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'preconnect',
            href: 'https://fonts.gstatic.com',
            crossorigin: 'anonymous'
          }
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400..700&family=Noto+Sans+TC:wght@400..700&family=Noto+Serif+SC:wght@400..700&family=Noto+Serif+TC:wght@400..700&display=swap'
          }
        },
        {
          tag: 'script',
          attrs: {
            src: '/DNS-Worker/scripts/mermaid.min.js',
            defer: true,
          },
        },
        {
          tag: 'script',
          content: `
            async function renderMermaidDiagrams() {
              let m = window.mermaid;
              if (!m) {
                try {
                  const mod = await import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs');
                  m = mod.default;
                } catch (e) {
                  if (typeof mermaid === 'undefined') {
                    setTimeout(renderMermaidDiagrams, 100);
                    return;
                  }
                  m = window.mermaid;
                }
              }

              const preBlocks = Array.from(document.querySelectorAll('pre[data-language="mermaid"], pre.language-mermaid'));
              if (!preBlocks.length) return;

              const isDark = document.documentElement.dataset.theme === 'dark' || 
                             document.documentElement.classList.contains('dark') ||
                             document.body?.classList.contains('dark');

              m.initialize({
                startOnLoad: false,
                theme: isDark ? 'dark' : 'default',
                securityLevel: 'loose',
                fontFamily: 'inherit'
              });

              for (let i = 0; i < preBlocks.length; i++) {
                const pre = preBlocks[i];
                if (pre.dataset.mermaidRendered === 'true') continue;

                const lineElements = Array.from(pre.querySelectorAll('.ec-line'));
                let code = '';
                if (lineElements.length > 0) {
                  code = lineElements.map(el => el.textContent || '').join('\\n');
                } else {
                  code = pre.textContent || '';
                }

                code = code.trim();
                if (!code) continue;

                pre.dataset.mermaidRendered = 'true';
                const container = pre.closest('.expressive-code') || pre.closest('figure') || pre;
                const id = 'mermaid_' + i + '_' + Math.random().toString(36).slice(2, 8);

                try {
                  const { svg } = await m.render(id, code);
                  const wrapper = document.createElement('div');
                  wrapper.className = 'mermaid-container';
                  wrapper.style.display = 'flex';
                  wrapper.style.justifyContent = 'center';
                  wrapper.style.margin = '1.5rem 0';
                  wrapper.style.overflowX = 'auto';
                  wrapper.innerHTML = svg;
                  container.replaceWith(wrapper);
                } catch (err) {
                  console.error('Failed to render Mermaid diagram #' + i + ':', err, code);
                }
              }
            }

            if (document.readyState === 'loading') {
              document.addEventListener('DOMContentLoaded', renderMermaidDiagrams);
            } else {
              renderMermaidDiagrams();
            }
            document.addEventListener('astro:page-load', renderMermaidDiagrams);
            document.addEventListener('astro:after-swap', renderMermaidDiagrams);
          `,
        },
        {
          tag: 'script',
          content: `
            // Mirror heading <Badge /> elements into Starlight's desktop and mobile TOC links
            function syncTocHeadingBadges() {
              const badgeMap = new Map();
              const headings = document.querySelectorAll('.sl-markdown-content :is(h1, h2, h3, h4, h5, h6)[id]');
              for (const heading of headings) {
                const badge = heading.querySelector('.sl-badge');
                if (badge) {
                  badgeMap.set(heading.id, badge);
                }
              }
              if (!badgeMap.size) return;

              const tocLinks = document.querySelectorAll('starlight-toc a[href^="#"], mobile-starlight-toc a[href^="#"]');
              for (const link of tocLinks) {
                if (link.dataset.badgeSynced === 'true' || link.querySelector('.sl-toc-badge')) continue;

                const rawId = (link.getAttribute('href') || '').slice(1);
                let decodedId = rawId;
                try {
                  decodedId = decodeURIComponent(rawId);
                } catch {
                  // Keep rawId if href contains malformed percent-encoding
                }

                const sourceBadge = badgeMap.get(rawId) || badgeMap.get(decodedId);
                if (!sourceBadge) continue;

                const clone = sourceBadge.cloneNode(true);
                clone.classList.add('sl-toc-badge');
                link.classList.add('sl-toc-link-with-badge');
                link.appendChild(clone);
                link.dataset.badgeSynced = 'true';
              }
            }

            if (document.readyState === 'loading') {
              document.addEventListener('DOMContentLoaded', syncTocHeadingBadges);
            } else {
              syncTocHeadingBadges();
            }
            document.addEventListener('astro:page-load', syncTocHeadingBadges);
            document.addEventListener('astro:after-swap', syncTocHeadingBadges);
          `,
        },
        {
          tag: 'meta',
          attrs: {
            name: 'keywords',
            content: 'DNS, DoH, DoT, DoQ, ECH, RFC 8484, RFC 7858, RFC 9250, RFC 9460, Cloudflare Workers, Node.js, SQLite, NIST FIPS 203, ML-KEM-768, Post-Quantum Cryptography, AdBlock, Protective DNS, Android Private DNS'
          }
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image',
            content: 'https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats.webp'
          }
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:type',
            content: 'website'
          }
        },
        {
          tag: 'meta',
          attrs: {
            property: 'og:site_name',
            content: 'DNS Worker Documentation'
          }
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:card',
            content: 'summary_large_image'
          }
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:image',
            content: 'https://raw.githubusercontent.com/Oppidi/DNS-Worker/main/docs/screenshots/dns_worker-stats.webp'
          }
        },
        {
          tag: 'meta',
          attrs: {
            name: 'theme-color',
            content: '#3b82f6'
          }
        }
      ],
      sidebar: [
        {
          label: 'Getting Started',
          translations: {
            'zh-CN': '开始使用',
            'zh-cn': '开始使用',
            'zh-TW': '開始使用',
            'zh-tw': '開始使用',
          },
          items: [
            {
              label: 'Overview',
              translations: {
                'zh-CN': '项目概述',
                'zh-cn': '项目概述',
                'zh-TW': '專案概述',
                'zh-tw': '專案概述',
              },
              slug: 'guide/overview',
            },
            {
              label: 'Quick Start',
              translations: {
                'zh-CN': '快速上手',
                'zh-cn': '快速上手',
                'zh-TW': '快速上手',
                'zh-tw': '快速上手',
              },
              slug: 'guide/quickstart',
            },
          ],
        },
        {
          label: 'Architecture',
          translations: {
            'zh-CN': '系统架构',
            'zh-cn': '系统架构',
            'zh-TW': '系統架構',
            'zh-tw': '系統架構',
          },
          items: [
            {
              label: 'System Architecture',
              translations: {
                'zh-CN': '系统架构设计',
                'zh-cn': '系统架构设计',
                'zh-TW': '系統架構設計',
                'zh-tw': '系統架構設計',
              },
              slug: 'architecture/overview',
            },
            {
              label: 'Design & Coding Standards',
              translations: {
                'zh-CN': '设计与编码规范',
                'zh-cn': '设计与编码规范',
                'zh-TW': '設計與編碼規範',
                'zh-tw': '設計與編碼規範',
              },
              slug: 'architecture/standards',
            },
          ],
        },
        {
          label: 'Deployment',
          translations: {
            'zh-CN': '部署指南',
            'zh-cn': '部署指南',
            'zh-TW': '部署指南',
            'zh-tw': '部署指南',
          },
          items: [
            {
              label: 'Architecture & Matrix',
              translations: {
                'zh-CN': '架构与部署选型',
                'zh-cn': '架构与部署选型',
                'zh-TW': '架構與部署選型',
                'zh-tw': '架構與部署選型',
              },
              slug: 'deployment/matrix',
            },
            {
              label: 'Database Modes & Deployment',
              translations: {
                'zh-CN': '数据库配置与引擎选型',
                'zh-cn': '数据库配置与引擎选型',
                'zh-TW': '資料庫配置與引擎選型',
                'zh-tw': '資料庫配置與引擎選型',
              },
              slug: 'deployment/database',
            },
            {
              label: 'Cloudflare Workers Edge (Recommended)',
              translations: {
                'zh-CN': 'Cloudflare Workers 边缘模式 (首选推荐)',
                'zh-cn': 'Cloudflare Workers 边缘模式 (首选推荐)',
                'zh-TW': 'Cloudflare Workers 邊緣模式 (首選推薦)',
                'zh-tw': 'Cloudflare Workers 邊緣模式 (首選推薦)',
              },
              slug: 'deployment/cloudflare',
            },
            {
              label: 'Standalone Server / VPS',
              translations: {
                'zh-CN': '独立服务器 / VPS (Serverfull)',
                'zh-cn': '独立服务器 / VPS (Serverfull)',
                'zh-TW': '獨立伺服器 / VPS (Serverfull)',
                'zh-tw': '獨立伺服器 / VPS (Serverfull)',
              },
              slug: 'deployment/serverfull',
            },
            {
              label: 'Background Service Management',
              translations: {
                'zh-CN': '常驻后台服务管理',
                'zh-cn': '常驻后台服务管理',
                'zh-TW': '常駐背景服務管理',
                'zh-tw': '常駐背景服務管理',
              },
              slug: 'deployment/service',
            },
          ],
        },
        {
          label: 'Networking & Endpoints',
          translations: {
            'zh-CN': '网络与接入点',
            'zh-cn': '网络与接入点',
            'zh-TW': '網路與接入點',
            'zh-tw': '網路與接入點',
          },
          items: [
            {
              label: 'Endpoints & Client Setup',
              translations: {
                'zh-CN': '接入点配置与客户端设置',
                'zh-cn': '接入点配置与客户端设置',
                'zh-TW': '接入點配置與客戶端設定',
                'zh-tw': '接入點配置與客戶端設定',
              },
              slug: 'networking/endpoints',
            },
            {
              label: 'Upstreams & Network Architecture',
              translations: {
                'zh-CN': '上游解析与网络架构',
                'zh-cn': '上游解析与网络架构',
                'zh-TW': '上游解析與網路架構',
                'zh-tw': '上游解析與網路架構',
              },
              slug: 'networking/upstreams',
            },
          ],
        },
        {
          label: 'Domain Filtering & Rules',
          translations: {
            'zh-CN': '域名过滤与规则',
            'zh-cn': '域名过滤与规则',
            'zh-TW': '網域名稱過濾與規則',
            'zh-tw': '網域名稱過濾與規則',
          },
          items: [
            {
              label: 'Domain Filtering & Blocklists',
              translations: {
                'zh-CN': '域名过滤与规则引擎',
                'zh-cn': '域名过滤与规则引擎',
                'zh-TW': '網域名稱過濾與規則引擎',
                'zh-tw': '網域名稱過濾與規則引擎',
              },
              slug: 'filtering/rules',
            },
          ],
        },
        {
          label: 'Security & Advanced',
          translations: {
            'zh-CN': '进阶与安全',
            'zh-cn': '进阶与安全',
            'zh-TW': '進階與安全',
            'zh-tw': '進階與安全',
          },
          items: [
            {
              label: 'TLS Certificates & Permissions',
              translations: {
                'zh-CN': 'TLS 证书与权限最佳实践',
                'zh-cn': 'TLS 证书与权限最佳实践',
                'zh-TW': 'TLS 憑證與權限最佳實踐',
                'zh-tw': 'TLS 憑證與權限最佳實踐',
              },
              slug: 'advanced/tls-certs',
            },
            {
              label: 'About Post-Quantum Resistance',
              translations: {
                'zh-CN': '关于后量子抵御',
                'zh-cn': '关于后量子抵御',
                'zh-TW': '關於後量子抵禦',
                'zh-tw': '關於後量子抵禦',
              },
              slug: 'advanced/pqc-e2ee',
            },
            {
              label: 'Local-First Architecture (OPFS)',
              translations: {
                'zh-CN': '本地优先架构 (OPFS)',
                'zh-cn': '本地优先架构 (OPFS)',
                'zh-TW': '本地優先架構 (OPFS)',
                'zh-tw': '本地優先架構 (OPFS)',
              },
              slug: 'advanced/local-first',
            },
            {
              label: 'Authentication, Keys & KEK',
              translations: {
                'zh-CN': '身份认证、密钥体系与信封加密',
                'zh-cn': '身份认证、密钥体系与信封加密',
                'zh-TW': '身分認證、金鑰體系與信封加密',
                'zh-tw': '身分認證、金鑰體系與信封加密',
              },
              slug: 'advanced/security-auth',
            },
            {
              label: 'Compliance Statements',
              translations: {
                'zh-CN': '合规声明',
                'zh-cn': '合规声明',
                'zh-TW': '合規聲明',
                'zh-tw': '合規聲明',
              },
              slug: 'advanced/compliance',
            },
            {
              label: 'Threat Model & Trust Boundaries',
              translations: {
                'zh-CN': '威胁模型与信任边界',
                'zh-cn': '威胁模型与信任边界',
                'zh-TW': '威脅模型與信任邊界',
                'zh-tw': '威脅模型與信任邊界',
              },
              slug: 'advanced/threat-model',
            },
          ],
        },
        {
          label: 'Maintenance & Operations',
          translations: {
            'zh-CN': '维护与运维',
            'zh-cn': '维护与运维',
            'zh-TW': '維護與維運',
            'zh-tw': '維護與維運',
          },
          items: [
            {
              label: 'Retention, Maintenance & Lifecycle',
              translations: {
                'zh-CN': '数据留存、维护任务与生命周期',
                'zh-cn': '数据留存、维护任务与生命周期',
                'zh-TW': '資料留存、維護任務與生命週期',
                'zh-tw': '資料留存、維護任務與生命週期',
              },
              slug: 'maintenance/lifecycle',
            },
          ],
        },
        {
          label: 'WebMCP (AI Integration)',
          translations: {
            'zh-CN': 'MCP 与 AI 集成',
            'zh-cn': 'MCP 与 AI 集成',
            'zh-TW': 'MCP 與 AI 整合',
            'zh-tw': 'MCP 與 AI 整合',
          },
          items: [
            {
              label: 'WebMCP Overview & Architecture',
              translations: {
                'zh-CN': 'WebMCP 总览与安全架构',
                'zh-cn': 'WebMCP 总览与安全架构',
                'zh-TW': 'WebMCP 總覽與安全架構',
                'zh-tw': 'WebMCP 總覽與安全架構',
              },
              slug: 'mcp/overview',
            },
            {
              label: 'Read-Only Diagnostics & Analytics',
              translations: {
                'zh-CN': '只读诊断与分析',
                'zh-cn': '只读诊断与分析',
                'zh-TW': '唯讀診斷與分析',
                'zh-tw': '唯讀診斷與分析',
              },
              slug: 'mcp/diagnostics',
            },
            {
              label: 'Rules & Filter Subscriptions',
              translations: {
                'zh-CN': '规则编排与列表订阅',
                'zh-cn': '规则编排与列表订阅',
                'zh-TW': '規則編排與清單訂閱',
                'zh-tw': '規則編排與清單訂閱',
              },
              slug: 'mcp/rules-filtering',
            },
            {
              label: 'Access Points, Profiles & Admin Ops',
              translations: {
                'zh-CN': '接入点、策略与运维观测',
                'zh-cn': '接入点、策略与运维观测',
                'zh-TW': '接入點、策略與運維觀測',
                'zh-tw': '接入點、策略與運維觀測',
              },
              slug: 'mcp/access-ops',
            },
          ],
        },
        {
          label: 'Reference & FAQ',
          translations: {
            'zh-CN': '参考与排错',
            'zh-cn': '参考与排错',
            'zh-TW': '參考與排錯',
            'zh-tw': '參考與排錯',
          },
          items: [
            {
              label: 'CLI Reference',
              translations: {
                'zh-CN': 'CLI 命令手册',
                'zh-cn': 'CLI 命令手册',
                'zh-TW': 'CLI 指令手冊',
                'zh-tw': 'CLI 指令手冊',
              },
              slug: 'reference/cli',
            },
            {
              label: 'API Reference',
              translations: {
                'zh-CN': 'API / 应用程序接口',
                'zh-cn': 'API / 应用程序接口',
                'zh-TW': 'API / 應用程式介面',
                'zh-tw': 'API / 應用程式介面',
              },
              slug: 'reference/api',
            },
            {
              label: 'Troubleshooting & FAQ',
              translations: {
                'zh-CN': '常见问题与排错',
                'zh-cn': '常见问题与排错',
                'zh-TW': '常見問題與排錯',
                'zh-tw': '常見問題與排錯',
              },
              slug: 'faq/troubleshooting',
            },
          ],
        },
      ],
      customCss: [
        './src/styles/custom.css',
      ],
    }),
  ],
});
