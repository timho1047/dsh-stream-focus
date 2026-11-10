import { DISCLOSURE_MOTION_MS, closeDisclosure, openDisclosure } from "./disclosure-motion.js";
import { FollowSteward } from "./follow-steward.js";
import { RowDisclosureController } from "./row-disclosure.js";
import { latestTurnRows, outerScroller, runningFlow } from "./live-transcript.js";
import { decideWindow, } from "./decision.js";
const FLOW_SELECTOR = '[data-chat-flow]:not([data-step-process-content])';
const FLOW_SLOT_SELECTOR = '[data-slot="conversation.chat.flow"]';
const RUNNING_SELECTOR = '[data-chat-running]';
const DISCLOSURE_SELECTOR = '[data-disclosure-row][aria-expanded]';
const BASH_SELECTOR = '[data-sample="bash"][aria-expanded]';
const FLOW_ROW = '[data-chat-flow-key]';
const ATTRIBUTE_FILTER = [
    'aria-expanded',
    'data-chat-following-tail',
    'data-chat-running',
    'data-expanded',
    'data-state',
];
function containsFlowRow(nodes) {
    for (const node of nodes) {
        if (node.nodeType !== 1)
            continue;
        const element = node;
        if (element.matches(FLOW_ROW) || element.querySelector(FLOW_ROW) !== null)
            return true;
    }
    return false;
}
/**
 * Row-level enhancement for Detailed and Verbose Turns.
 *
 * Those modes intentionally render process rows flat, without a group body to
 * cap or scroll. This conductor only opens the current reasoning/tool rows and
 * respects the mode's collapse semantics: Detailed may fold older automatic
 * rows, Verbose never does.
 */
export class FlatRowConductor {
    mode;
    doc;
    win;
    active = false;
    frame = null;
    observer = null;
    rows;
    pendingClose = new Set();
    closeAttempts = new Map();
    follow = null;
    /**
     * @param mode - Detailed or Verbose.
     * @param doc - document owning the transcript.
     * @param win - window supplying observers and animation frames.
     */
    constructor(mode, doc = document, win = window) {
        this.mode = mode;
        this.doc = doc;
        this.win = win;
        this.rows = new RowDisclosureController(doc, win, false);
    }
    /** Start observing flat process rows. Idempotent. */
    start() {
        if (this.active)
            return;
        this.active = true;
        this.rows.start();
        const body = this.doc.body;
        if (body !== null) {
            this.observer = new this.win.MutationObserver(records => { this.onMutations(records); });
            this.observer.observe(body, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: [...ATTRIBUTE_FILTER],
            });
        }
        this.attachOuterFollow();
        this.sync();
    }
    /** Stop observing. Verbose rows that were opened stay open by design. */
    stop() {
        if (!this.active)
            return;
        this.active = false;
        this.rows.stop();
        this.observer?.disconnect();
        this.observer = null;
        if (this.frame !== null) {
            this.win.cancelAnimationFrame(this.frame);
            this.frame = null;
        }
        this.detachOuterFollow();
        this.rows.reset();
        this.pendingClose.clear();
    }
    /** Reconcile the newest Turn's flat rows. Public for tests. */
    sync() {
        if (!this.active)
            return;
        const flow = runningFlow(this.doc);
        if (flow === null) {
            if (this.mode === 'detailed')
                this.resetAutoRows();
            return;
        }
        const rows = latestTurnRows(flow);
        if (rows.length === 0)
            return;
        const elements = new Map();
        const candidates = [];
        let order = 0;
        for (const row of rows) {
            const candidate = this.candidate(row, order++);
            if (candidate === undefined)
                continue;
            elements.set(candidate.key, candidate);
            const { element: _element, ...model } = candidate;
            candidates.push(model);
        }
        const decision = decideWindow({ open: true, suppressed: false, candidates });
        const opens = decision.open
            .map(key => elements.get(key))
            .filter((candidate) => candidate !== undefined && !candidate.open && candidate.element.isConnected);
        // Cross-fade: the new row opens while the old one collapses, so there is no
        // frame with neither the thinking nor the Tool body mounted.
        for (const candidate of opens) {
            this.openRow(candidate.element);
            this.rows.markAuto(candidate.key);
        }
        if (this.mode === 'detailed') {
            const targets = new Set(decision.targets);
            for (const key of decision.close) {
                const candidate = elements.get(key);
                if (candidate === undefined || !candidate.open || !candidate.element.isConnected)
                    continue;
                // Tool bodies can be expensive to animate and a lingering old tool is
                // more disruptive than an instant close; thinking rows keep the fade.
                this.closeRow(candidate.element, candidate.key, candidate.kind === 'tool');
            }
            this.closeStaleRows(flow, targets);
        }
        this.follow?.rearmAfterMotion(DISCLOSURE_MOTION_MS + 90);
    }
    /** Restore the rows this conductor opened when the running Turn ends. */
    resetAutoRows() {
        for (const row of this.doc.querySelectorAll('[data-chat-flow-kind]')) {
            const key = row.getAttribute('data-chat-flow-key');
            if (key === null || !this.rows.isAuto(key) || this.rows.isClosing(key))
                continue;
            const candidate = this.candidate(row, 0);
            if (candidate === undefined || !candidate.open || candidate.manual === 'open')
                continue;
            this.closeRow(candidate.element, key, true);
        }
        this.pendingClose.clear();
        const present = new Set();
        for (const row of this.doc.querySelectorAll('[data-chat-flow-kind]')) {
            const key = row.getAttribute('data-chat-flow-key');
            if (key !== null)
                present.add(key);
        }
        for (const key of this.rows.ownedKeys()) {
            if (!present.has(key))
                this.rows.forgetAuto(key);
        }
    }
    /**
     * Close automatic rows of the running Turn that are no longer targets.
     *
     * Only rows this conductor opened are eligible. DSH keeps some rows open on
     * its own (history, nested subcalls); toggling those would fight its own
     * policy and re-render the transcript on every reconciliation.
     */
    closeStaleRows(flow, targets) {
        for (const row of flow.querySelectorAll('[data-chat-flow-kind]')) {
            const candidate = this.candidate(row, 0);
            if (candidate === undefined || targets.has(candidate.key) || !candidate.open
                || candidate.active || candidate.manual === 'open')
                continue;
            if (!this.rows.isAuto(candidate.key) || this.rows.isClosing(candidate.key))
                continue;
            this.closeRow(candidate.element, candidate.key, true);
        }
    }
    attachOuterFollow() {
        const outer = outerScroller(this.doc);
        if (outer === null)
            return;
        this.follow?.release();
        this.follow = FollowSteward.acquire(outer, this.win);
    }
    detachOuterFollow() {
        this.follow?.release();
        this.follow = null;
    }
    openRow(element) {
        openDisclosure(element, this.win, () => this.click(element));
        this.follow?.rearmAfterMotion(DISCLOSURE_MOTION_MS + 90);
    }
    closeRow(element, key, immediate = false) {
        if (this.rows.isClosing(key))
            return false;
        if (immediate) {
            this.click(element);
            this.follow?.rearmAfterMotion(DISCLOSURE_MOTION_MS + 90);
            if (element.getAttribute('aria-expanded') !== 'true') {
                this.rows.forgetAuto(key);
                this.closeAttempts.delete(key);
                return false;
            }
            // A click that did not change the disclosure must not be repeated forever.
            const attempts = (this.closeAttempts.get(key) ?? 0) + 1;
            this.closeAttempts.set(key, attempts);
            if (attempts >= 3) {
                this.rows.forgetAuto(key);
                this.closeAttempts.delete(key);
            }
            return false;
        }
        this.rows.markClosing(key);
        const animated = closeDisclosure(element, this.win, () => {
            this.rows.clearClosing(key);
            if (this.active)
                this.click(element);
            if (element.getAttribute('aria-expanded') !== 'true')
                this.rows.forgetAuto(key);
        }, this.pendingClose);
        if (!animated) {
            this.rows.clearClosing(key);
            return false;
        }
        this.follow?.rearmAfterMotion(DISCLOSURE_MOTION_MS + 90);
        return animated;
    }
    click(element) {
        this.rows.runAutomatic(() => { element.click(); });
    }
    candidate(row, order) {
        const key = row.getAttribute('data-chat-flow-key');
        if (key === null)
            return undefined;
        const thinking = row.querySelector('[data-variant="think"]');
        const bash = row.querySelector('[data-sample="bash"]');
        const tool = row.querySelector('[data-tool]');
        const kind = thinking !== null
            ? 'reasoning'
            : bash !== null || tool !== null ? 'tool' : undefined;
        if (kind === undefined)
            return undefined;
        const disclosure = kind === 'reasoning'
            ? thinking?.querySelector(DISCLOSURE_SELECTOR)
            // A PTC run_code row contains nested Bash subcalls. The outer tool
            // disclosure owns the visible Code row; the nested Bash control is not
            // the row this conductor should toggle.
            : tool?.querySelector(DISCLOSURE_SELECTOR) ?? bash;
        if (disclosure === null || disclosure === undefined)
            return undefined;
        const state = kind === 'reasoning'
            ? thinking?.getAttribute('data-state')
            : tool?.getAttribute('data-state') ?? bash?.getAttribute('data-state');
        return {
            key,
            kind,
            order,
            open: disclosure.getAttribute('aria-expanded') === 'true',
            active: state === 'running' || state === 'preparing',
            auto: this.rows.isAuto(key),
            manual: this.rows.manual(key),
            element: disclosure,
        };
    }
    schedule() {
        if (!this.active || this.frame !== null)
            return;
        this.frame = this.win.requestAnimationFrame(() => {
            this.frame = null;
            this.sync();
        });
    }
    onMutations(records) {
        for (const record of records) {
            const target = record.target instanceof Element ? record.target : record.target.parentElement;
            if (target === null)
                continue;
            if (record.type === 'attributes') {
                const name = record.attributeName;
                if (name === 'data-chat-running' || name === 'data-chat-following-tail') {
                    this.schedule();
                    return;
                }
                if (name !== null && ATTRIBUTE_FILTER.includes(name)
                    && target.closest('[data-chat-turn], [data-chat-flow]') !== null) {
                    this.schedule();
                    return;
                }
                continue;
            }
            if (record.type === 'childList') {
                const flowChanged = containsFlowRow(record.addedNodes) || containsFlowRow(record.removedNodes);
                if (!flowChanged && target.closest('[data-chat-flow]') === null)
                    continue;
                // Token and Markdown churn inside an open body must not schedule a sync,
                // but a newly inserted/removed flow row still can change ownership.
                if (!flowChanged && target.closest('[data-open]') !== null)
                    continue;
                this.follow?.noteGrowth();
                this.schedule();
                return;
            }
        }
    }
}
//# sourceMappingURL=flat-rows.js.map