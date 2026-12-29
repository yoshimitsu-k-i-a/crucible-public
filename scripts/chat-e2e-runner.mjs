import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpBrowserDriver } from '../dist/verification/visual/cdp-browser.js';
import { startChatE2eServer } from './chat-e2e-server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(REPO_ROOT, '.crucible-runtime', 'e2e', 'chat-e2e-live');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function saveShot(driver, fileName) {
  const buf = await driver.captureScreenshot();
  const full = path.join(OUT_DIR, fileName);
  fs.writeFileSync(full, buf);
  return full;
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const srv = await startChatE2eServer({ port: 0, sandbox: true, liveAgent: false });
  const driver = new CdpBrowserDriver({ launchTimeoutMs: 25_000, stepTimeoutMs: 20_000 });
  const results = [];
  const shots = [];

  const runCheck = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? '' });
      console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, ok: false, detail: msg });
      console.error(`[FAIL] ${name} — ${msg}`);
    }
  };

  try {
    await driver.withSession(async () => {
      // === Part 1: Slim Chat Sidebar (/) ===
      await driver.setViewport(1280, 800);
      await driver.navigate(srv.url, { loadWaitMs: 3000 });

      await runCheck('01-chat-slim-initial-load', async () => {
        await driver.waitForCondition(
          `Boolean(document.querySelector('#swarmPanel.swarm-summary-card') && !document.querySelector('#swarmPanel').hidden && document.querySelector('#sessionList .session-item.is-running .session-status-dot.is-running'))`,
          { timeoutMs: 12_000 },
        );
        await sleep(250);
        const info = await driver.evaluateJson(`({
          cspViolations: window.__crucibleCspViolations || [],
          consoleErrors: window.__crucibleConsoleErrors || [],
          noHeavyFlowInChat: document.querySelector('#swarmFlowBoard') === null && document.querySelector('.swarm-table') === null && document.querySelector('.swarm-log-list') === null,
          hasTopbarFlowBtn: Boolean(document.querySelector('#orchTopbarBadge')),
          hasOpenDetailBtn: Boolean(document.querySelector('#openFlowPanelBtn')?.getBoundingClientRect().width),
          hasApproval: Boolean(document.querySelector('#swarmPanel button[data-orch-action="approve"]')),
          summaryText: (document.querySelector('#swarmPanel .swarm-summary-meta')?.textContent || '').trim(),
          summaryHeight: Math.round(document.querySelector('#swarmPanel')?.getBoundingClientRect().height || 0),
          pillCount: document.querySelectorAll('#swarmPanel .swarm-summary-pill').length,
          openSidebarLayoutOk: Boolean(
            document.querySelector('#chatSidebar')?.hidden === false &&
            document.querySelector('#sidebarCloseBtn')?.hidden === false &&
            document.querySelector('#sidebarToggleBtn')?.hidden === true
          ),
        })`);
        shots.push(await saveShot(driver, '01-chat-slim-desktop.png'));
        assert(info.cspViolations.length === 0 && info.consoleErrors.length === 0, `Errors: ${JSON.stringify(info)}`);
        assert(info.noHeavyFlowInChat, `Heavy flow DOM must NOT live in Chat sidebar: ${JSON.stringify(info)}`);
        assert(info.hasTopbarFlowBtn && info.hasOpenDetailBtn && info.hasApproval, `Missing flow panel launch buttons: ${JSON.stringify(info)}`);
        assert(info.summaryHeight > 0 && info.summaryHeight <= 110, `Summary card should stay compact (<=110px), got ${info.summaryHeight}px`);
        assert(info.openSidebarLayoutOk, `Sidebar header layout mismatch: ${JSON.stringify(info)}`);
        return `compact=${info.summaryHeight}px, pills=${info.pillCount}, "${info.summaryText}", csp=0, consoleErr=0`;
      });

      await runCheck('02-open-flow-btn-posts-message', async () => {
        await driver.evaluateJson(`document.querySelector('#openFlowPanelBtn').click()`);
        await sleep(150);
        const posted = await driver.evaluateJson(`(window.__cruciblePostedMessages || []).some(m => m && m.type === 'openExecutionFlow')`);
        assert(posted, 'Clicking Cockpit should post { type: "openExecutionFlow" }');
        return 'posted openExecutionFlow OK';
      });

      await runCheck('03-chat-send-and-streaming-reply', async () => {
        const beforeMsgs = await driver.evaluateJson(`document.querySelectorAll('#timeline > .msg').length`);
        await driver.evaluateJson(`(() => {
          const inp = document.querySelector('#promptInput');
          inp.value = 'Show current progress.';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#sendBtn').click();
        })()`);
        await driver.waitForCondition(
          `Array.from(document.querySelectorAll('#timeline .msg')).some(m => (m.textContent || '').includes('Response (E2E stub)') && m.querySelector('.mermaid-canvas svg'))`,
          { timeoutMs: 12_000 },
        );
        await sleep(250);
        const layout = await driver.evaluateJson(`(() => {
          const svg = document.querySelector('#timeline .mermaid-canvas svg');
          const canvas = svg.parentElement.closest(".mermaid-canvas");
          const frame = canvas.getBoundingClientRect(), box = svg.getBoundingClientRect();
          const style = getComputedStyle(canvas), diagram = getComputedStyle(svg);
          const innerWidth = canvas.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return { width: box.width, height: box.height, innerWidth, padding: style.padding,
            overflow: style.overflowX, display: diagram.display,
            offset: Math.abs(box.left + box.right - frame.left - frame.right) / 2,
            ratioError: svg.viewBox.baseVal.width ? Math.abs(box.height -
              box.width * svg.viewBox.baseVal.height / svg.viewBox.baseVal.width) : null };
        })()`);
        assert(layout.width > 0 && layout.height > 0 && layout.width <= layout.innerWidth + 1 &&
          layout.padding === '10px' && layout.overflow === 'auto' && layout.display === 'block' &&
          layout.offset <= 1 && layout.ratioError !== null && layout.ratioError <= 1,
          `Mermaid chart must fit, stay centered and retain its aspect ratio: ${JSON.stringify(layout)}`);
        const afterInfo = await driver.evaluateJson(`({
          afterMsgs: document.querySelectorAll('#timeline > .msg').length,
          cardEmbedded: Boolean(document.querySelector('#timeline > .msg.assistant #swarmPanel.is-embedded.swarm-summary-card')),
          noHeavyInChat: document.querySelector('#swarmFlowBoard') === null,
          cspViolations: (window.__crucibleCspViolations || []).length,
          consoleErrors: (window.__crucibleConsoleErrors || []).length,
        })`);
        shots.push(await saveShot(driver, '03-chat-reply.png'));
        assert(afterInfo.afterMsgs >= beforeMsgs + 2, `Expected +2 msgs: before=${beforeMsgs}, after=${afterInfo.afterMsgs}`);
        assert(afterInfo.cardEmbedded && afterInfo.noHeavyInChat, `Expected slim embedded summary card: ${JSON.stringify(afterInfo)}`);
        assert(afterInfo.cspViolations === 0 && afterInfo.consoleErrors === 0, `Errors: ${JSON.stringify(afterInfo)}`);
        return `msgs ${beforeMsgs} -> ${afterInfo.afterMsgs}, embedded summary card OK`;
      });

      await runCheck('04-unified-report-and-inline-thread', async () => {
        const rep = await driver.evaluateJson(`fetch('/api/simulate-report', { method: 'POST' }).then(r => r.json())`);
        assert(rep.ok, `simulate-report failed: ${JSON.stringify(rep)}`);
        await driver.waitForCondition(
          `Boolean(document.querySelector('#timeline .msg.assistant > .msg-continuations .msg-continuation-item'))`,
          { timeoutMs: 8_000 },
        );
        const prevMainMsgs = await driver.evaluateJson(`document.querySelectorAll('#timeline > .msg').length`);
        await driver.evaluateJson(`(() => {
          const btn = document.querySelector('#timeline .msg.assistant button.comment-msg-btn[data-comment-kind="message"]');
          if (!btn) throw new Error('missing comment-msg-btn');
          btn.click();
          const inp = document.querySelector('#inlineCommentInput');
          inp.value = 'Summarize this reply in one line.';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#inlineCommentSendBtn').click();
        })()`);
        await driver.waitForCondition(
          `Boolean(document.querySelector('.inline-thread .inline-thread-reply')) && !document.querySelector('.msg.assistant.pending')`,
          { timeoutMs: 12_000 },
        );
        const postSend = await driver.evaluateJson(`(() => {
          const msgEl = document.querySelector('#timeline .msg.assistant');
          const bodyEl = msgEl ? msgEl.querySelector('.msg-body') : null;
          const threadEl = msgEl ? Array.from(msgEl.children).find(c => c.classList && c.classList.contains('inline-thread')) : null;
          const bodyRect = bodyEl ? bodyEl.getBoundingClientRect() : null;
          const threadRect = threadEl ? threadEl.getBoundingClientRect() : null;
          return {
            afterMainMsgs: document.querySelectorAll('#timeline > .msg').length,
            threadCount: document.querySelectorAll('.inline-thread').length,
            threadUserText: (threadEl?.querySelector('.inline-thread-user-text')?.textContent || '').trim(),
            threadReplyCount: threadEl ? threadEl.querySelectorAll('.inline-thread-reply').length : 0,
            hasReplyBtn: Boolean(threadEl && threadEl.querySelector('button[data-thread-reply]')),
            threadBelowBody: Boolean(bodyRect && threadRect && threadRect.top >= bodyRect.bottom - 2),
            threadOrder: threadEl ? getComputedStyle(threadEl).order : '',
            cspViolations: (window.__crucibleCspViolations || []).length,
            consoleErrors: (window.__crucibleConsoleErrors || []).length,
          };
        })()`);
        assert(postSend.afterMainMsgs === prevMainMsgs, `Expected unchanged top-level msg count: prev=${prevMainMsgs}, after=${postSend.afterMainMsgs}`);
        assert(postSend.threadCount >= 1 && postSend.threadReplyCount >= 1 && postSend.hasReplyBtn, `Thread missing: ${JSON.stringify(postSend)}`);
        assert(postSend.threadBelowBody, `Expected message inline-thread visually below .msg-body: ${JSON.stringify(postSend)}`);
        assert(postSend.threadUserText.includes('Summarize this reply in one line.'), `Missing comment text: ${JSON.stringify(postSend)}`);

        // Also reply directly to the continuation report item and confirm it mounts inside .msg-continuation-item
        await driver.evaluateJson(`(() => {
          const btn = document.querySelector('#timeline .msg-continuation-item button.comment-msg-btn[data-comment-kind="report"]');
          if (!btn) throw new Error('missing report comment-msg-btn');
          btn.click();
          const inp = document.querySelector('#inlineCommentInput');
          inp.value = 'Confirm receipt of the completion report.';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#inlineCommentSendBtn').click();
        })()`);
        await driver.waitForCondition(
          `Boolean(document.querySelector('#timeline .msg-continuation-item .inline-thread .inline-thread-reply')) && !document.querySelector('.msg.assistant.pending')`,
          { timeoutMs: 12_000 },
        );
        const repInfo = await driver.evaluateJson(`(() => {
          const cont = document.querySelector('#timeline .msg-continuation-item');
          const cBody = cont ? cont.querySelector('.msg-body') : null;
          const cThread = cont ? cont.querySelector('.inline-thread') : null;
          const cBodyRect = cBody ? cBody.getBoundingClientRect() : null;
          const cThreadRect = cThread ? cThread.getBoundingClientRect() : null;
          return {
            afterMainMsgs: document.querySelectorAll('#timeline > .msg').length,
            insideCont: Boolean(cThread),
            belowContBody: Boolean(cBodyRect && cThreadRect && cThreadRect.top >= cBodyRect.bottom - 2),
            cspViolations: (window.__crucibleCspViolations || []).length,
            consoleErrors: (window.__crucibleConsoleErrors || []).length,
          };
        })()`);
        await driver.evaluateJson(`(() => { const el = document.querySelector('#timeline .msg-continuation-item .inline-thread'); if (el) el.scrollIntoView({ block: 'center' }); })()`);
        await sleep(200);
        shots.push(await saveShot(driver, '05c-sent-threaded-comments.png'));
        assert(repInfo.afterMainMsgs === prevMainMsgs, `Expected unchanged top-level msg count after report reply: prev=${prevMainMsgs}, after=${repInfo.afterMainMsgs}`);
        assert(repInfo.insideCont && repInfo.belowContBody, `Expected report inline-thread inside & below continuation body: ${JSON.stringify(repInfo)}`);
        assert(repInfo.cspViolations === 0 && repInfo.consoleErrors === 0, `Errors: ${JSON.stringify(repInfo)}`);
        return `mainMsgs=${repInfo.afterMainMsgs} (unchanged), msgThreadBelowBody=true, reportThreadInsideBelow=true`;
      });

      await runCheck('05-session-create-and-switch', async () => {
        const initialCount = await driver.evaluateJson(`Number(document.querySelector('#sessionCountBadge')?.textContent || '0')`);
        await driver.evaluateJson(`document.querySelector('#newBtn').click()`);
        await driver.waitForCondition(
          `Number(document.querySelector('#sessionCountBadge')?.textContent || '0') === ${initialCount + 1}`,
          { timeoutMs: 8_000 },
        );
        await driver.waitForCondition(`document.querySelector('#swarmPanel')?.hidden === true`, { timeoutMs: 8_000 });
        await driver.evaluateJson(`(() => {
          const prev = document.querySelector('#sessionList button.session-row:not(.is-current)');
          if (prev) prev.click();
        })()`);
        await driver.waitForCondition(`document.querySelector('#swarmPanel')?.hidden === false`, { timeoutMs: 8_000 });
        return `sessions ${initialCount} -> ${initialCount + 1}, emptySessionCardHidden=true`;
      });

      await runCheck('06-narrow-chat-380x760', async () => {
        await driver.setViewport(380, 760);
        await driver.evaluateJson(`window.dispatchEvent(new Event('resize'))`);
        await sleep(250);
        const metrics = await driver.evaluateJson(`({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          openBtnClipped: Boolean(document.querySelector('#openFlowPanelBtn') && document.querySelector('#openFlowPanelBtn').getBoundingClientRect().right > window.innerWidth + 1),
          cspViolations: (window.__crucibleCspViolations || []).length,
          consoleErrors: (window.__crucibleConsoleErrors || []).length,
        })`);
        shots.push(await saveShot(driver, '06-narrow-380x760.png'));
        assert(metrics.cspViolations === 0 && metrics.consoleErrors === 0, `Errors: ${JSON.stringify(metrics)}`);
        assert(metrics.overflowX <= 1 && !metrics.openBtnClipped, `Narrow overflow/clipping: ${JSON.stringify(metrics)}`);
        return JSON.stringify(metrics);
      });

      // === Part 2: Dedicated Wide Execution Flow Editor Panel (/flow) ===
      await driver.setViewport(1280, 800);
      await driver.navigate(`${srv.url}/flow`, { loadWaitMs: 3000 });

      await runCheck('07-flow-panel-wide-initial', async () => {
        await driver.waitForCondition(`Boolean(document.querySelector('#cpLegacy'))`, { timeoutMs: 12_000 });
        await driver.evaluateJson(`document.querySelector('#cpLegacy').click()`);
        await driver.waitForCondition(
          `Boolean(document.querySelector('#swarmFlowBoard .swarm-flow-grid') && document.querySelectorAll('#swarmTableWrap table tbody tr').length >= 2)`,
          { timeoutMs: 12_000 },
        );
        await sleep(250);
        const info = await driver.evaluateJson(`({
          title: (document.querySelector('.flow-title')?.textContent || '').trim(),
          incidents: Array.from(document.querySelectorAll('#swarmFlowBoard .tm-causal-chip'), el => el.textContent).join(' '),
          lanes: document.querySelectorAll('#swarmFlowBoard .tm-lane-row').length,
          edges: document.querySelectorAll('#swarmFlowBoard .tm-svg-edge-pill').length,
          tableCols: document.querySelectorAll('#swarmTableWrap thead th').length,
          groupRows: document.querySelectorAll('#swarmTableWrap tbody tr.swarm-group-row').length,
          logVisible: Boolean(document.querySelector('#swarmLogSection') && !document.querySelector('#swarmLogSection').hidden),
          noTurnFilterBar: document.querySelector('#flowTurnBar') === null && document.querySelector('#flowTurnTabs') === null,
          ballChip: (document.querySelector('#swarmBallChip')?.textContent || '').trim(),
          cspViolations: (window.__crucibleCspViolations || []).length,
          consoleErrors: (window.__crucibleConsoleErrors || []).length,
        })`);
        shots.push(await saveShot(driver, '02-flow-panel-wide.png'));
        assert(info.cspViolations === 0 && info.consoleErrors === 0, `Errors: ${JSON.stringify(info)}`);
        assert(info.title === 'Execution flow — Topology' && info.edges > 0 && info.lanes >= 2 && info.tableCols === 8 && info.groupRows >= 1 && info.logVisible && info.noTurnFilterBar, `Flow panel mismatch: ${JSON.stringify(info)}`);
        assert(info.incidents.includes('Code tests (verify_unit') && info.incidents.includes('Review feedback') && info.incidents.includes('Implement (run_fix'), `Missing English incident timeline: ${info.incidents}`);
        return `lanes=${info.lanes}, edges=${info.edges}, cols=${info.tableCols}, chip="${info.ballChip}", csp=0, consoleErr=0`;
      });

      await runCheck('08-flow-panel-controls-and-live-transitions', async () => {
        const res = await driver.evaluateJson(`(() => {
          document.querySelector('button[data-nav="proc"]').click();
          document.querySelector('#swarmGroupSeg button[data-swarm-group="chronological"]').click();
          const chronoGroups = document.querySelectorAll('#swarmTableWrap tbody tr.swarm-group-row').length;
          document.querySelector('#swarmGroupSeg button[data-swarm-group="process"]').click();
          const procGroups = document.querySelectorAll('#swarmTableWrap tbody tr.swarm-group-row').length;
          document.querySelector('#swarmGroupSeg button[data-swarm-group="task"]').click();
          document.querySelector('button[data-nav="details"]').click();
          document.querySelector('#swarmLogToggleBtn').click();
          const decCnt = document.querySelectorAll('#swarmLogWrap li.swarm-log-item').length;
          document.querySelector('#swarmLogFilterSeg button[data-swarm-log-filter="log"]').click();
          const logCnt = document.querySelectorAll('#swarmLogWrap li.swarm-log-item').length;
          document.querySelector('#swarmLogFilterSeg button[data-swarm-log-filter="all"]').click();
          const allCnt = document.querySelectorAll('#swarmLogWrap li.swarm-log-item').length;
          return { chronoGroups, procGroups, decCnt, logCnt, allCnt };
        })()`);
        assert(res.chronoGroups === 0 && res.procGroups >= 1 && res.decCnt >= 3 && res.logCnt >= 4 && res.allCnt === res.decCnt + res.logCnt, `Controls mismatch: ${JSON.stringify(res)}`);

        const s1 = await driver.evaluateJson(`fetch('/api/simulate-step', { method: 'POST' }).then(r => r.json())`);
        assert(s1.ok && s1.activeStage === 'M:verify_unit', `Unexpected step 1: ${JSON.stringify(s1)}`);
        await driver.waitForCondition(`(document.querySelector('#swarmBallChip')?.textContent || '').includes('M:verify_unit')`, { timeoutMs: 10_000 });
        const s2 = await driver.evaluateJson(`fetch('/api/simulate-step', { method: 'POST' }).then(r => r.json())`);
        assert(s2.ok && s2.activeStage === 'Q:review_diff', `Unexpected step 2: ${JSON.stringify(s2)}`);
        await driver.waitForCondition(`(document.querySelector('#swarmBallChip')?.textContent || '').includes('Q:review_diff')`, { timeoutMs: 10_000 });

        // Test inline row comment submission from wide Execution Flow tab
        await driver.evaluateJson(`(() => {
          document.querySelector('button[data-nav="proc"]').click();
          const btn = document.querySelector('#swarmTableWrap button.swarm-row-comment-btn');
          if (!btn) throw new Error('missing swarm-row-comment-btn');
          btn.click();
          const inp = document.querySelector('#flowCommentInput');
          inp.value = 'A question from the Details tab.';
          document.querySelector('#flowCommentSendBtn').click();
        })()`);
        await sleep(200);
        const sentFlowComment = await driver.evaluateJson(`(window.__cruciblePostedMessages || []).some(m => m && m.type === 'flowComment' && String(m.text || '').includes('A question from the Details tab.'))`);
        assert(sentFlowComment, 'Expected flowComment posted from Execution Flow row');
        return `grouping OK, logs (${res.decCnt}/${res.logCnt}/${res.allCnt}), M:verify_unit -> Q:review_diff, flowComment OK`;
      });
    });
  } finally {
    await srv.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  console.log(`Screenshots saved to: ${OUT_DIR}`);
  for (const s of shots) console.log(`  - ${s}`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
