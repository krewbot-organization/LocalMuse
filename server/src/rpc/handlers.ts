import { TEXT as WEEK_AHEAD } from "../feed/week-ahead.ts";
import { BUNDLED_LOGOS, composioLogo } from "../apps/logos.ts";
import type { Services } from "../app.ts";
import { importCookies } from "../browser/cookie-import.ts";
import { loginFromCard } from "../browser/login-card.ts";
import { completeCard, declineCard, findCard } from "../chats/cards.ts";
import { MESSAGES_ON } from "../mcp/tools/mac.ts";
import { macPermissions } from "../mac/mac-permissions.ts";
import type { VaultInput } from "../vault/vault.ts";
import type { Connector, Device, FeedPost } from "../protocol/models.ts";
import { PAGE_FILES } from "../memory/wiki.ts";
import { BAD_PROOF_MESSAGE, RpcError } from "../core/errors.ts";
import { COMPILED, NO_CHROMIUM_MAC } from "../browser/browsers.ts";
import { toConversation } from "../friends/friends.ts";
import type { PublicJwk } from "../protocol/http.ts";
import { ErrorCodes, type ParamsOf } from "../protocol/methods.ts";
import { logger } from "../core/log.ts";
import { PROVIDERS } from "../runtime/providers.ts";
import { modelServerUrlProblem, serverModels } from "../runtime/local/local-model.ts";
import { CONTEXT_CHOICES, DEFAULT_CONTEXT } from "../runtime/local/models.ts";
import { localCompactPoint } from "../runtime/opencode/opencode-engine.ts";
import { finishSetup } from "../settings/first-run.ts";
import { drawAssistantName } from "../settings/assistant-names.ts";
import { applyChange, merge, submitSecret, undoChange, type SettingsChange } from "../settings/agent-settings.ts";
import { removeAccount } from "../mcp/tools/configure.ts";
import { RpcRouter } from "./router.ts";
import { checkKeyProof } from "../relay/gate.ts";
import { isAppAction } from "../approvals/approvals.ts";
import { GUEST_OWNER_ONLY, GUEST_REMOVE_DEVICE, OTHERS_MAC, MAX_PAIRING_VALID_MS, SHARED_ADD_DEVICE } from "../devices/device-registry.ts";
import { keyId } from "../relay/signed.ts";
import { ownerOnlyChanges, sharingWidened } from "../security/critical.ts";
import { ALPHA_FEATURES, alphaOn, FRIENDS_OFF, VOICE_CALLS_OFF } from "../settings/features.ts";
import { checkGrant } from "../push/relay-push.ts";
import { COMPACT_AT, modelName, type ModelUsage } from "../telemetry/usage.ts";

/** Wire every protocol method to the services. Kept thin: logic lives in the services. */
const log = logger("rpc");

import type { VaultEntry } from "../protocol/models.ts";

/**
 * Before a shorter context (`tokens`): the chats already past its summary point are summarized on the model as it is
 * now (archived ones too), then `apply` runs. The change waits for them, shown in Settings; when one fails, nothing
 * changes and Settings says `failed`. Returns `apply`'s promise when nothing had to be summarized.
 */
function summarizeThen(s: Services, tokens: number, apply: () => void | Promise<void>, failed: string): void | Promise<void> {
  s.localModel.setContextChange({});
  const long = s.usage.longerThan("opencode", localCompactPoint(tokens) ?? tokens);
  if (!long.length) return apply();
  s.localModel.setContextChange({ summarizing: true });
  void (async () => {
    try {
      for (const chatId of long) await s.turns.compact(chatId);
      // Still "summarizing" while it saves: a model or context change meanwhile is refused, not overwritten.
      await apply();
      s.localModel.setContextChange({});
    } catch (err) {
      log.warn("couldn't summarize a long chat; nothing changes", { error: String(err) });
      s.localModel.setContextChange({ error: failed });
    }
  })();
}

/**
 * Sets the context length of the model the person runs (settings.json localModel.context), then runs `then` and gets
 * this Mac's model ready with it. Chats already past a shorter one's summary point are summarized first (summarizeThen).
 */
export function changeLocalContext(s: Services, tokens: number, then: () => void = () => {}) {
  const before = s.settings.file.value.localModel?.context ?? DEFAULT_CONTEXT;
  const apply = () => {
    if (tokens !== before)
      s.settings.file.update((d) => void (d.localModel = { ...d.localModel, context: tokens as (typeof CONTEXT_CHOICES)[number] }));
    then();
    // This Mac's llama-server starts again with it (about 30 s); OpenCode is told it on its next turn.
    s.localModel.prepare();
  };
  void summarizeThen(s, tokens, apply, `Couldn't summarize a long chat, so the context length stays at ${before / 1024}K.`);
}

export function buildRouter(s: Services): RpcRouter {
  const r = new RpcRouter();
  /**
   * On a hosted assistant a guest does what the owner does, but managing it stays the owner's (security review
   * 2026-12-06): the model and its keys, the vault, sharing, and turning full access on.
   */
  const ownerOnly = (device: { account?: string }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
  };
  /** Your model server's address as typed, checked; without the trailing slashes. */
  const modelServerUrl = (url: string) => {
    const trimmed = url.trim().replace(/\/+$/, "");
    const problem = modelServerUrlProblem(trimmed);
    if (problem) throw RpcError.invalidParams(problem);
    return trimmed;
  };
  /** The chat's notice when the model becomes your model server, or its address changes while in use. */
  const modelServerNotice = () => {
    const url = s.settings.file.value.localModel?.url;
    if (url && s.settings.setupDone) s.notify(`The model is now your model server at ${new URL(url).host}.`, "info");
  };

  r.on("server.info", () => s.info());
  r.on("server.erase", async ({ passcode, confirm }, { device }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY); // only its owner deletes it
    // Erase keeps a typed confirmation from every device, the host too: the word "erase", or,
    // from an older app, the passcode.
    if (confirm !== undefined) {
      if (confirm !== "erase") throw RpcError.invalidParams('Type "erase" to confirm');
    } else if (passcode !== undefined) await s.passcode.verify(passcode, device.name);
    else throw RpcError.invalidParams('Type "erase" to confirm');
    s.critical.announce(device, "Erasing everything");
    // After this reply: the server stops, wipes its data and restarts empty (design §17).
    setTimeout(() => void s.erase(), 250);
    return { ok: true as const };
  });
  r.on("sync.since", ({ seq }, { device }) => {
    const r = s.events.since(seq);
    return { ...r, events: r.events.map((e) => s.eventFor(e, device.id)) };
  });

  r.on("chats.list", ({ includeArchived }) => ({ chats: s.chats.list(includeArchived) }));
  r.on("chats.create", ({ title }) => ({ chat: s.chats.create(title) }));
  r.on("chats.rename", ({ chatId, title }) => ({ chat: s.chats.rename(chatId, title) }));
  r.on("chats.archive", ({ chatId, archived }) => ({ chat: s.chats.setArchived(chatId, archived) }));
  r.on("chats.delete", async ({ chatId }) => {
    const deleted = await s.chats.deleteAfter(chatId, async () => {
      const session = s.chats.engineSession(chatId, "opencode");
      const workers = s.chats.workerIds(chatId);
      const ids = [chatId, ...workers];
      for (const id of ids) s.turns.forget(id);
      await Promise.all(ids.map((id) => s.turns.idle(id)));
      for (const id of workers) {
        const child = s.chats.engineSession(id, "opencode") ?? s.chats.taskOf(id);
        if (child) s.localModel.gate.drop(child);
      }
      await s.localModel.dropChat(session);
    });
    s.turns.fillSlots();
    for (const id of deleted) s.approvals.expire("its chat was deleted", () => true, id);
    s.schedules.chatDeleted(chatId);
    return { ok: true as const };
  });
  r.on("chats.startFresh", async () => {
    await s.turns.startFresh(s.chats.mainChatId());
    return { ok: true as const };
  });
  r.on("chats.markRead", ({ chatId, through }) => ({ chat: s.chats.markRead(chatId, through) }));
  r.on("workers.list", () => ({ workers: s.chats.workers() }));
  r.on("workers.stop", async ({ id }) => {
    await s.turns.stopWorker(id);
    return { ok: true as const };
  });
  // Its transcript's events come to this connection only while it's open.
  r.on("workers.watch", ({ id }, ctx) => {
    const connectionId = ctx.connectionId;
    if (connectionId && s.transcripts.watch(connectionId, id)) ctx.onClose?.(() => s.transcripts.watch(connectionId));
    return { ok: true as const };
  });

  r.on("messages.list", ({ chatId, before, limit }) => s.chats.listMessages(chatId, { before, limit }));
  r.on("messages.send", ({ chatId, text, attachmentIds, timeZone, clientMsgId, via }, { device }) => {
    s.chats.assertOpen(chatId); // Reject before dismissing cards or checking for a retry.
    const sent = clientMsgId ? s.chats.findByClientId(chatId, clientMsgId) : undefined;
    if (sent) return { message: sent }; // a retry: its turn already ran or is queued
    if (!text.trim() && !attachmentIds?.length) throw new RpcError(-32602, "Message is empty");
    // A call's message only while calls are on (off is dormant: no prompt text about them).
    const call = via === "call" && alphaOn(s.settings.file.value, "voiceCalls") ? ("call" as const) : undefined;
    // A long read on a Mac's model would be seconds of silence on a call.
    if (call && s.settings.model.provider === "mac-local")
      throw RpcError.conflict("Voice calls don't run on the model on this Mac. Choose a cloud model in Settings → Model to call.");
    const message = s.turns.send(chatId, text, {
      attachmentIds,
      timeZone,
      clientMsgId,
      platform: device.platform,
      via: call,
      watch: device.platform === "iphone" && !call ? (m) => s.push.watchReply(device.id, m) : undefined,
      asker: s.account.macAccount(device),
    });
    // After the user's 15th message, Start at login is offered once.
    s.macAccess.userMessageSent(chatId);
    return { message };
  });
  async function activityAddress(deviceId: string, address: ParamsOf<"messages.activity">["address"]) {
    if (!address) return;
    const { token, topic, environment, grant } = address;
    const did = s.devices.didOf(deviceId);
    const relay = grant
      ? {
          grant,
          did: did!,
          ...(await checkGrant(grant, {
            aid: s.relayGate.aid,
            did,
            token,
            environment,
            activity: true,
            nowSeconds: Math.floor(Date.now() / 1000),
          })),
        }
      : undefined;
    return { token, topic, environment, relay };
  }
  r.on("session.ongoingWork", async ({ address }, { device }) => {
    const chatId = s.push.ongoingWork(device.id, await activityAddress(device.id, address));
    return chatId ? { chatId } : {};
  });
  r.on("messages.tapped", ({ messageId }) => {
    s.unasked.tapped(messageId);
    return { ok: true as const };
  });
  // A guest's device doesn't count the owner's.
  r.on("messages.takeUnaskedCounts", ({ since }, { device }) =>
    s.account.roleOf(device) === "guest" ? { delivered: 0, noticed: 0 } : s.unasked.takeCounts(since),
  );
  r.on("messages.activity", async ({ messageId, address }, { device }) => ({
    phase: s.push.activity(device.id, messageId, await activityAddress(device.id, address)),
  }));
  r.on("turn.cancel", ({ chatId }) => ({ cancelled: s.turns.cancel(chatId) }));

  r.on("search.query", ({ q }, { device }) => ({
    hits: [
      ...s.chats.search(q),
      ...s.library.search(q).map((item) => ({ kind: "library" as const, item })),
      ...s.feed
        .search(q)
        .filter((p) => maySee(p, device))
        .map((post) => ({ kind: "feed" as const, post })),
      ...s.tracking.search(q).map((item) => ({ kind: "tracking" as const, item })),
    ],
  }));

  r.on("approvals.list", ({ status }) => ({ approvals: s.approvals.list(status === "pending") }));
  r.on("approvals.decide", async ({ id, decision, fullAccess, always, text, details, answerId }, { device }) => {
    // An answer the device withdrew (it gave up waiting) never takes effect, however late it arrives.
    s.approvals.refuseWithdrawn(answerId, device.id);
    const a = s.approvals.get(id);
    if (a.parentChatId && a.status === "pending") s.turns.checkWorkerAnswer(a.chatId, undefined, s.account.macAccount(device));
    // On a hosted assistant a guest decides no owner-only card: removing a device (but its own).
    if (s.account.roleOf(device) === "guest" && a.kind === "devices" && s.approvals.argsOf(id)?.id !== device.id)
      throw RpcError.forbidden(GUEST_REMOVE_DEVICE);
    // Nor a settings card that changes what only the owner changes, whoever's chat it's
    // in: checked against the settings as they are now.
    if (decision === "approve" && a.tool === "settings_update" && s.account.roleOf(device) === "guest") {
      const change = s.approvals.argsOf(id) as SettingsChange | undefined;
      const now = s.settings.file.value;
      if (!change || ownerOnlyChanges(now, merge(now, change)).length) throw RpcError.forbidden(GUEST_OWNER_ONLY);
    }
    // An MCP server on someone's Mac: only that person lets it run, or changes what it may do.
    if (decision === "approve") {
      const account = s.account.macAccount(device);
      const now = s.settings.file.value;
      const change = a.tool === "settings_update" ? (s.approvals.argsOf(id) as SettingsChange | undefined) : undefined;
      if (
        (a.tool.includes("__") && !s.connectors.mayAllow(a.tool.replace("__", "/"), account)) ||
        (change &&
          s.connectors.changesOthersMac(
            now,
            merge(now, s.connectors.keepOthersMacs(now, change, s.approvals.askerOf(id) ?? s.chats.askerOf(a.chatId))),
            account,
          ))
      )
        throw RpcError.forbidden(OTHERS_MAC);
    }
    if (fullAccess) ownerOnly(device);
    if (fullAccess && (decision !== "approve" || !a.offersFullAccess))
      throw RpcError.invalidParams("Only an approval that offers it can turn full access on");
    // Ask-only: one tap, from any device (decision 12); announced like the same change made in Settings.
    if (decision === "approve" && a.critical) s.critical.announce(device, `Approved #${id}: ${a.action.split("\n")[0]}`);
    // Decided first (it throws if the card is stale), then full access on: the same change as in Settings.
    // An editable card (a friend's drafted answer) sends `text` in place of its draft.
    const approval = s.approvals.decide(id, decision, { always, text, details });
    if (fullAccess && !s.settings.fullAccess) applyChange(s, a.chatId, { fullAccess: true }, false);
    return { approval };
  });
  r.on("approvals.withdraw", ({ id, answerId }, { device }) => ({ approval: s.approvals.withdraw(id, answerId, device.id) }));
  r.on("approvals.retry", ({ id }, { device }) => {
    // The turn starts first, then the card is marked: one whose chat is gone stays as it was, and says why.
    const approval = s.approvals.retry(id, (a) => {
      if (!s.chats.exists(a.chatId)) throw RpcError.conflict("Its chat was deleted, so there's nowhere to try it again");
      s.turns.retryApproval(a, s.account.macAccount(device));
    });
    return { approval };
  });
  const alwaysFor = (device: Device) =>
    s.approvals.alwaysList().filter((x) => !isAppAction(x.kind) || s.connectors.mayAllow(x.scope, s.account.macAccount(device)));
  r.on("always.list", (_, { device }) => ({ always: alwaysFor(device) }));
  r.on("always.backToAsk", ({ kind, scope }, { device }) => {
    if (isAppAction(kind) && !s.connectors.mayAllow(scope, s.account.macAccount(device))) throw RpcError.notFound("Always choice");
    s.approvals.backToAsk(kind, scope);
    return { always: alwaysFor(device) };
  });

  r.on("schedules.list", () => ({ schedules: s.schedules.list() }));
  r.on("schedules.runs", ({ id, before, limit }) => s.chats.history(id, limit ?? 30, before));
  r.on("schedules.setPaused", ({ id, paused }) => ({ schedule: s.schedules.update(id, { paused }) }));
  r.on("schedules.delete", ({ id }) => {
    s.schedules.delete(id);
    return { ok: true as const };
  });
  r.on("schedules.markSeen", ({ id }) => ({ schedule: s.schedules.markSeen(id) }));
  r.on("schedules.runNow", ({ id }) => {
    s.schedules.runNow(id);
    return { ok: true as const };
  });

  r.on("tracking.list", () => {
    const tidy = s.tracking.tidy();
    return { items: s.tracking.list(), ...(tidy ? { tidy } : {}), groups: true };
  });
  r.on("tracking.closed", () => ({ items: s.tracking.closed() }));
  r.on("tracking.answerNotice", ({ id, noticeId, mine }) => ({ item: s.tracking.answerNotice(id, noticeId, mine) }));
  r.on("tracking.answerTidy", ({ kind, close, keep }) => ({ items: s.tracking.answerTidy(kind, close, keep) }));
  r.on("tracking.setDone", ({ id, done }) => ({ item: s.tracking.setDone(id, done) }));
  r.on("tracking.snooze", ({ id, until }) => ({ item: s.tracking.snooze(id, until) }));
  r.on("tracking.dismiss", ({ id }) => ({ item: s.tracking.dismiss(id) }));

  // What was promised in the owner's mail: a guest's device gets an empty list, and can't touch one.
  const notGuest = (device: { account?: string }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.notFound("Promise");
  };
  const promiseList = () => {
    const promises = s.promises.show();
    if (!alphaOn(s.settings.file.value, "proactive")) return { promises: [] };
    const finding = s.settings.file.value.promises;
    const texts = finding?.texts ?? true;
    const textsLookedAt = texts ? s.promiseTexts.lookedAt() : undefined;
    return {
      promises,
      mail: finding?.mail ?? true,
      ...(s.interests.shared() ? {} : { texts, ...(textsLookedAt ? { textsLookedAt } : {}) }),
    };
  };
  r.on("promises.list", (_, { device }) => (s.account.roleOf(device) === "guest" ? { promises: [] } : promiseList()));
  r.on("promises.setFinding", async ({ mail, texts }, { device }) => {
    ownerOnly(device);
    await s.settings.file.update(
      (d) => void (d.promises = { ...d.promises, ...(mail === undefined ? {} : { mail }), ...(texts === undefined ? {} : { texts }) }),
    );
    return promiseList();
  });
  r.on("training.answer", async ({ messageId, allow }, { device }) => {
    ownerOnly(device);
    const message = await s.training.answer(messageId, allow);
    if (allow) void s.promiseTexts.look();
    return { message };
  });
  // Asked by the owner's app once it's connected: it knows the card.
  r.on("training.state", (_, { device }) => {
    ownerOnly(device);
    s.training.known();
    return s.training.state();
  });
  r.on("training.set", async ({ allow, covers }, { device }) => {
    ownerOnly(device);
    return s.training.set(allow, covers);
  });
  r.on("promises.setDone", ({ id, done }, { device }) => {
    notGuest(device);
    return { promise: s.promises.setState(id, done ? "done" : "open") };
  });
  r.on("promises.remove", ({ id }, { device }) => {
    notGuest(device);
    return { promise: s.promises.setState(id, "removed") };
  });

  // News on a topic worked out from the owner's chats: for a guest it isn't there.
  const maySee = (post: FeedPost, device: { account?: string }) => !post.ownerOnly || s.account.roleOf(device) !== "guest";
  const seen = (id: string, device: { account?: string }) => {
    const post = s.feed.find(id);
    if (post && !maySee(post, device)) throw RpcError.notFound("Feed post");
    return id;
  };
  r.on("feed.list", (_, { device }) => {
    const lastSeenAt = s.feed.lastSeenAt;
    // Friends off (alpha): its "ask a friend" suggestions stay, unseen, until it's back on.
    const friendsOn = alphaOn(s.settings.file.value, "friends");
    const posts = s.feed.list().filter((p) => (friendsOn || p.sourceType !== "friend") && maySee(p, device));
    return { posts, ...(lastSeenAt ? { lastSeenAt } : {}) };
  });
  r.on("feed.markSeen", () => ({ lastSeenAt: s.feed.markSeen() }));
  r.on("feed.hide", ({ id }, { device }) => ({ post: s.feed.hide(seen(id, device)) }));
  r.on("feed.lessLikeThis", ({ id }, { device }) => {
    const post = s.feed.lessLikeThis(seen(id, device));
    // No model writes this one, so none could take the hint. A guest only hides it: the post is the owner's.
    const off = post.sourceRef.startsWith("cal:week-") && s.settings.file.value.feed?.weekAhead !== false;
    if (off && s.account.roleOf(device) !== "guest") {
      s.settings.file.update((d) => void (d.feed = { ...d.feed, weekAhead: false }));
      s.chats.addMessage(s.chats.mainChatId(), "agent", [{ type: "text", text: WEEK_AHEAD.off }]);
    }
    return { post };
  });
  // A guest sees the written lines, as in the memory; what was worked out from the owner's chats is the owner's.
  r.on("feed.interests", (_, { device }) => ({
    interests: s.account.roleOf(device) === "guest" ? s.interests.list(true) : s.interests.show(),
  }));
  r.on("feed.addInterest", async ({ text }, { device }) => {
    ownerOnly(device);
    await s.interests.add(text);
    return { interests: s.interests.list() };
  });
  r.on("feed.removeInterest", async ({ id }, { device }) => {
    ownerOnly(device);
    await s.interests.remove(id);
    return { interests: s.interests.list() };
  });
  r.on("feed.track", ({ id }, { device }) => s.feed.track(seen(id, device)));

  r.on("ideas.list", () => ({ ideas: s.ideas.list(s.ideasSetUp()) }));
  r.on("ideas.start", ({ id, skipParts }, { device }) => {
    const chatId = s.chats.mainChatId();
    const idea = s.ideas.get(id);
    const message = s.turns.send(chatId, `Let's do it: ${idea.title}`, {
      platform: device.platform,
      asker: s.account.macAccount(device),
      idea: { id, brief: s.ideas.brief(idea, skipParts) },
    });
    return { idea: s.ideas.markStarted(id, chatId), chatId, message };
  });
  r.on("ideas.feedback", ({ id }) => ({ idea: s.ideas.moreLikeThis(id) }));
  r.on("ideas.dismiss", ({ id, reason, text }) => ({ idea: s.ideas.dismiss(id, reason, text) }));

  r.on("accounts.list", () => ({ accounts: s.accountsApi.all() }));
  r.on("accounts.connectMail", async (p) => ({ account: await s.mailAccounts.connect(p) }));
  r.on("accounts.remove", async ({ id }, { device }) => {
    s.critical.announce(device, "Removing an account");
    await removeAccount(s, id);
    return { ok: true as const };
  });

  r.on("library.list", () => ({ items: s.library.list() }));
  // Friends (docs/localmuse/friends.md).
  // Friends is an alpha feature (docs/localmuse/alpha-features.md): while it's off, nothing of it is served. The
  // lists come back empty (so an older app shows nothing), everything else is refused.
  r.guard((method) => {
    if (!method.startsWith("friends.") || alphaOn(s.settings.file.value, "friends")) return;
    if (method === "friends.list" || method === "friends.invites") return;
    throw RpcError.forbidden(FRIENDS_OFF);
  });
  r.on("friends.list", () => ({ friends: alphaOn(s.settings.file.value, "friends") ? s.friends.list() : [] }));
  r.on("friends.createInvite", ({ label }, { device }) => {
    ownerOnly(device);
    return s.friends.createInvite(label);
  });
  r.on("friends.useInvite", async ({ link }, { device }) => {
    ownerOnly(device);
    return { friend: await s.friends.useInvite(link) };
  });
  r.on("friends.invites", () => ({ invites: alphaOn(s.settings.file.value, "friends") ? s.friends.openInvites() : [] }));
  r.on("friends.cancelInvite", ({ id }, { device }) => {
    ownerOnly(device);
    s.friends.cancelInvite(id);
    return { ok: true as const };
  });
  r.on("friends.rename", ({ friendId, name }, { device }) => {
    ownerOnly(device);
    return { friend: s.friends.rename(friendId, name) };
  });
  r.on("friends.remove", ({ friendId }, { device }) => {
    ownerOnly(device);
    s.friends.remove(friendId);
    return { ok: true as const };
  });
  r.on("friends.setSharing", ({ friendId, sharing }, { device }) => {
    ownerOnly(device);
    const f = s.friends.get(friendId);
    if (f.status === "removed") throw RpcError.notFound("Friend");
    const prev = s.settings.file.value.friends?.sharing?.[f.id];
    // Widening is critical (friends.md; the permissions model): the user doing it in the apps is
    // announced to every device; the assistant can only ask for it (an Ask-only card). Narrowing is neither.
    const wider = sharingWidened(prev, sharing);
    if (wider.length) s.critical.announce(device, `Sharing more with ${f.label} (${wider.join(", ")})`);
    s.settings.file.update((d) => {
      ((d.friends ??= {}).sharing ??= {})[f.id] = { ...sharing, label: f.label };
    });
    return { friend: s.friends.toFriend(s.friends.get(f.id)) };
  });
  r.on("friends.ask", ({ friendId, message }) => {
    const f = s.friends.get(friendId);
    return { conversation: toConversation(s.friends.ask(f, message, null)) };
  });
  r.on("friends.conversations", ({ friendId }) => ({ conversations: s.friends.conversations(s.friends.get(friendId).id) }));
  r.on("friends.messages", ({ friendId, conversationId, before, limit }) => ({
    messages: s.friends.messages(s.friends.get(friendId).id, { conversationId, before, limit }),
  }));
  r.on("spaces.list", () => ({ spaces: s.spaces.list() }));
  r.on("spaces.get", ({ name }) => s.spaces.get(name));
  r.on("spaces.saveState", ({ name, state }) => ({ space: s.spaces.saveState(name, state) }));
  r.on("spaces.setPinned", ({ name, pinned }) => ({ space: s.spaces.setPinned(name, pinned) }));
  r.on("spaces.delete", ({ name }) => {
    s.spaces.delete(name);
    return { ok: true as const };
  });
  r.on("library.delete", ({ id }) => {
    s.library.delete(id);
    s.events.publish({ type: "library.changed" });
    return { ok: true as const };
  });

  // A hosted assistant's devices carry their role, and a guest's its Apple email; self-hosted, none.
  r.on("devices.list", () => ({
    devices: s.devices.list().map((d) => {
      const role = s.account.roleOf(d);
      const { email, emailPrivate, ...rest } = d;
      if (role === "guest")
        return { ...rest, role, shared: true as const, ...(email ? { email } : {}), ...(emailPrivate ? { emailPrivate } : {}) };
      return role ? { ...rest, role } : rest;
    }),
  }));
  // Counted as use by the observer in app.ts (parking).
  r.on("devices.opened", () => ({ ok: true as const }));
  r.on("devices.setPushToken", async ({ token, environment, topic, grant }, { device }) => {
    if (!token) {
      s.devices.setPushAddress(device.id, null);
      return { ok: true as const };
    }
    // A grant lets alerts go through the relay, sealed to the device's push key (design §16): checked before
    // it's kept. Without one, any grant kept from before is dropped (the app stopped sending it). A grant that
    // doesn't check out is logged and left out; the address is still saved, for direct APNs.
    const did = s.devices.didOf(device.id);
    let relay: { grant: string; did: string; pushKey: string } | undefined;
    if (grant)
      try {
        const nowSeconds = Math.floor(Date.now() / 1000);
        relay = { grant, did: did!, ...(await checkGrant(grant, { aid: s.relayGate.aid, did, token, environment, nowSeconds })) };
      } catch (err) {
        log.warn("push grant refused; the address is kept without it", { device: device.id, error: (err as Error).message });
      }
    s.devices.setPushAddress(device.id, { token, environment, topic, ...(relay ? { relay } : {}) });
    return { ok: true as const };
  });
  // The push key, and Composio's key and sign-in below, are the assistant's own setup: its owner's. A guest still
  // connects its own apps through the assistant's Composio.
  r.on("push.setKey", async ({ keyId, teamId, key }, { device }) => {
    ownerOnly(device);
    try {
      await s.settings.setApnsKey(key ? { keyId, teamId, pem: key } : undefined);
    } catch (err) {
      throw new RpcError(-32602, (err as Error).message);
    }
    return { ok: true as const };
  });
  r.on("push.test", () => s.push.test());
  r.on("relay.usagePass", ({ digest }, { device }) => {
    if (!device.isHost && !s.devices.didOf(device.id)) throw RpcError.forbidden("Relay enrollment required");
    return s.relay.usagePass(digest);
  });
  r.on("relay.status", () => s.relay.status());
  // The KrewBot account (the cloud's protocol): a hosted assistant's, read on the host (and by krewbot
  // account status). Self-hosted assistants aren't on an account.
  r.on("account.status", (_p, { device }) => {
    if (!device.isHost) throw RpcError.forbidden("Only the machine running KrewBot reads its account");
    return s.account.status();
  });
  // Only the Mac running the server holds the DeviceCheck token that speaks for it (design §4).
  r.on("relay.registerDevice", ({ deviceCheck, voucher }, { device }) => {
    if (!device.isHost) throw RpcError.forbidden("Join from the Mac running KrewBot");
    return s.relay.registerDevice(deviceCheck, voucher);
  });
  // A device paired before this server joined the relay: its key, over its own (authenticated) connection, gets
  // it the relay route, as /pair would have (approved 2026-11-12, "relay.enroll").
  // Called again by an enrolled device, it renews the pass. The key comes with a proof the device holds it;
  // a key another paired device holds isn't moved.
  r.on("relay.enroll", async ({ publicJwk, proof }, { device }) => {
    if (device.isHost) throw RpcError.forbidden("This device runs the server: it needs no relay route");
    // A hosted assistant's gateway registered it: its devices renew their passes here too.
    const route = s.relayRoute({ orHosted: true });
    if (!route) throw RpcError.conflict("This server isn't on the KrewBot relay");
    let did: string;
    try {
      did = await keyId(publicJwk);
    } catch {
      throw new RpcError(-32602, "publicJwk isn't a P-256 public key");
    }
    try {
      await checkKeyProof(proof, { did, aid: s.relayGate.aid, nonce: `enroll:${device.id}`, nowSeconds: Math.floor(Date.now() / 1000) });
    } catch {
      throw new RpcError(ErrorCodes.BadProof, BAD_PROOF_MESSAGE, { error: "bad_proof" });
    }
    if (s.devices.didOf(device.id) !== did) s.devices.setDid(device.id, did);
    return { ...route, pass: await s.relayGate.issuePass(did) };
  });
  r.on("devices.remove", async ({ deviceId }, { device }) => {
    // Any paired device removes devices (self-hosted; hosted, an owner device); a guest only leaves.
    if (s.account.roleOf(device) === "guest" && deviceId !== device.id) throw RpcError.forbidden(GUEST_REMOVE_DEVICE);
    s.critical.announce(device, deviceId === device.id ? "Leaving this assistant" : "Removing a device");
    // An owner device that came in through the account is removed from it here too (the app files
    // the account's signed removal), so it can't join back on its key alone.
    const removed = s.devices.list().find((d) => d.id === deviceId);
    if (removed) s.account.removedHere(removed);
    s.devices.remove(deviceId);
    return { ok: true as const };
  });
  r.on("migration.status", () => s.migration.status());
  // The move to the cloud starts only on the Mac running the assistant; the iPhone follows it.
  const hostOnly = (device: { isHost: boolean }) => {
    if (!device.isHost) throw RpcError.forbidden("A move to the cloud is started on the Mac that runs this assistant");
  };
  const moveError = (err: unknown) => RpcError.conflict(err instanceof Error ? err.message : String(err));
  r.on("migration.cloud.start", async ({ maxDevices, oh, storageQuotaBytes }, { device }) => {
    hostOnly(device);
    return s.migration.cloudStart(maxDevices, oh, storageQuotaBytes).catch((err) => {
      throw moveError(err);
    });
  });
  r.on("migration.cloud.cancel", async (_p, { device }) => {
    hostOnly(device);
    return s.migration.cloudCancel().catch((err) => {
      throw moveError(err);
    });
  });
  r.on("migration.cloud.answer", async (answer, { device }) => {
    hostOnly(device);
    return s.migration.cloudAnswered(answer).catch((err) => {
      throw moveError(err);
    });
  });
  r.on("migration.connectCredentials", async (_p, { device }) => {
    if (!device.isHost) throw RpcError.forbidden("Only the Mac that ran this server can take its device on the new one");
    // In the cloud: where it joins through the owner's KrewBot account (no link, no invite).
    const join = s.migration.macJoin();
    if (join) return { serverId: s.settings.serverId, name: s.settings.assistantName, join: { ...join, key: join.key as PublicJwk } };
    // A fresh link from the new server each time (over the move's SSH), else the move's own while it lasts.
    let link: string;
    try {
      link = await s.migration.macLink();
    } catch (err) {
      throw RpcError.conflict(err instanceof Error ? err.message : String(err));
    }
    return { serverId: s.settings.serverId, name: s.settings.assistantName, link };
  });
  r.on("pairing.create", async ({ validMs }, { device }) => {
    // Off (a gateway's sign-in, or hosted): said first, whoever asks.
    const off = s.devices.pairingOffReason;
    if (off) throw RpcError.forbidden(off);
    // Self-hosted, any paired device adds devices; hosted, the owner's devices make invites, not a guest's.
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(SHARED_ADD_DEVICE);
    const noRoute = s.pairingNeedsRoute();
    if (noRoute) throw RpcError.conflict(noRoute);
    // Not announced from the host (2026-11-13): a code is minted on every QR refresh, `krewbot pair` and the
    // move's handoff try, and lets nobody in by itself.
    // A longer-lived code is the server's own (`krewbot pair --valid`): a paired Mac can't leave one behind.
    if (validMs !== undefined) {
      if (!device.isHost) throw RpcError.forbidden("A longer-lived code is made on the server itself: krewbot pair --valid");
      if (validMs > MAX_PAIRING_VALID_MS) throw new RpcError(-32602, "A code can last at most 30 days");
      const { code, expiresAt } = await s.devices.createPairingCode(device.id, validMs);
      return { code, expiresAt, link: await s.pairingLink(code, expiresAt) };
    }
    const { code, expiresAt } = await s.devices.createPairingCode(device.id);
    return { code, expiresAt, link: await s.pairingLink(code) };
  });

  r.on("settings.setModel", async ({ provider, token, model, fastModel, voiceModel }, { device }) => {
    // A guest picks models, the owner the provider and its key.
    if (provider !== s.settings.file.value.model?.provider || token?.trim()) ownerOnly(device);
    // A switch still summarizing long chats (below) would save its model once done, over this one: one at a time.
    if (s.localModel.contextChange.summarizing) throw RpcError.conflict("Still summarizing long chats for the last change.");
    s.critical.announce(device, "Changing the model");
    const before = s.settings.file.value.model?.provider;
    const local = PROVIDERS[provider].local;
    // Run on this Mac: one model does everything; none named is Recommended (KrewBot's pick, kept up to date), one
    // named is Advanced. Its download starts on its own.
    if (local === "mac") {
      model = fastModel = s.localModel.choose(model);
      s.localModel.choosing();
    }
    if (local === "server") {
      if (s.settings.file.value.gateway?.url) throw RpcError.forbidden("A hosted assistant can't use a model server of its own.");
      if (!s.settings.file.value.localModel?.url) throw RpcError.conflict("Add your model server's address first.");
    }
    if (!model && PROVIDERS[provider].engine === "opencode" && !PROVIDERS[provider].defaultModel)
      throw new RpcError(-32602, `Choose a model for ${PROVIDERS[provider].label}`);
    // Another model with the same provider keeps the token or key already saved (picking Opus on a Claude
    // subscription didn't mean signing in again).
    const keepsToken = !token?.trim() && s.settings.file.value.model?.provider === provider && !!(await s.settings.modelToken());
    if (!PROVIDERS[provider].keyless && !local && !token?.trim() && !keepsToken)
      throw new RpcError(-32602, `Paste the token or key for ${PROVIDERS[provider].label}`);
    if (token?.trim() && (await s.keyRefused?.(provider, token.trim())))
      throw new RpcError(-32602, `${PROVIDERS[provider].label} refused this key. Check it and paste it again.`);
    // The OpenAI API key and the ChatGPT plan are both OpenCode's `openai`: a saved ChatGPT sign-in would win.
    if (provider === "openai") s.forgetChatGPTSignIn();
    // A local provider takes no token: the cloud one saved stays for switching back.
    const save = () =>
      s.settings.setModel(provider, local ? undefined : token, { model, fastModel, ...(local === "mac" ? {} : { voiceModel }) });
    // Run on this Mac at a shorter context than now (a small Mac's pick): the long chats are summarized first, on the
    // model in use now (the new one may not fit at the old context), then the model and its context change together.
    const context = local === "mac" ? s.localModel.contextFor(model) : undefined;
    const now = s.settings.file.value.localModel?.context ?? DEFAULT_CONTEXT;
    if (context !== undefined && context < now) {
      await summarizeThen(
        s,
        context,
        async () => {
          await save();
          s.settings.file.update((d) => void (d.localModel = { ...d.localModel, context: context as (typeof CONTEXT_CHOICES)[number] }));
          s.localModel.prepare();
        },
        "Couldn't summarize a long chat, so the model stays as it was.",
      );
      return { info: s.info() };
    }
    await save();
    if (local === "mac") s.localModel.prepare();
    if (local === "server" && before !== provider) modelServerNotice();
    return { info: s.info() };
  });
  r.on("settings.signIn.start", async ({ provider, here }, { device }) => {
    ownerOnly(device);
    const started = await s.signIn.start(provider, here);
    s.metrics?.onboarding("sign_in", "started", provider);
    // Announced when the sign-in changes the model, once: not on each start (a retry, or a start given up, used
    // to post one apiece, 2026-11-24).
    void s.signIn.ended(started.id).then((end) => {
      s.metrics?.onboarding("sign_in", end.phase, provider);
      if (end.phase === "done") s.critical.announce(device, "Changing the model");
    });
    return started;
  });
  r.on("settings.signIn.status", ({ id }) => ({ state: s.signIn.status(id) }));
  r.on("settings.signIn.code", ({ id, code }, { device }) => {
    ownerOnly(device);
    s.signIn.submitCode(id, code);
    return { state: s.signIn.status(id) };
  });
  // Owner only: it can name the email Claude Code on the Mac is signed in with.
  r.on("settings.signIn.detect", (_p, { device }) => {
    ownerOnly(device);
    return s.signInDetector.detect();
  });
  r.on("settings.signIn.cancel", ({ id }) => {
    s.signIn.cancel(id);
    return { ok: true as const };
  });
  r.on("settings.listModels", async ({ provider, url: asked, key }) => {
    if (provider === "mac-local") return { models: s.localModel.info().models.map((m) => ({ id: m.id, name: m.name, free: true })) };
    if (provider === "model-server") {
      const saved = s.settings.file.value.localModel?.url;
      const url = asked === undefined ? saved : modelServerUrl(asked);
      if (url !== saved) return { models: await serverModels(url!, key?.trim() || undefined) };
      return { models: url ? await serverModels(url, key?.trim() || (await s.settings.modelServerKey())) : [] };
    }
    return { models: await s.modelCatalog.list(provider) };
  });
  // This Mac's model and your model server are the owner's to manage, as the provider and its key are.
  r.on("localModel.delete", async ({ id }, { device }) => {
    ownerOnly(device);
    await s.localModel.delete(id);
    return { info: s.info() };
  });
  r.on("localModel.setKeepLoaded", ({ on }, { device }) => {
    ownerOnly(device);
    s.settings.file.update((d) => void (d.localModel = { ...d.localModel, keepLoaded: on }));
    return { info: s.info() };
  });
  r.on("localModel.setContext", ({ tokens }, { device }) => {
    ownerOnly(device);
    const model = s.settings.file.value.model;
    if (model?.provider === "mac-local") s.localModel.checkContext(tokens);
    if (s.localModel.contextChange.summarizing) throw RpcError.conflict("Still summarizing long chats for the last change.");
    if (tokens === (s.settings.file.value.localModel?.context ?? DEFAULT_CONTEXT)) return { info: s.info() };
    s.critical.announce(device, "Changing the context length");
    // Recommended sets the context itself: an app from before it changing it chooses Advanced, from the model in use.
    const id = model?.provider === "mac-local" && !model.model ? s.localModel.current()?.id : undefined;
    if (id) {
      s.localModel.choosing();
      s.settings.file.update((d) => void (d.model = { ...d.model!, model: id, fastModel: id }));
    }
    changeLocalContext(s, tokens);
    return { info: s.info() };
  });
  r.on("localModel.setServer", async ({ url, key }, { device }) => {
    ownerOnly(device);
    if (s.settings.file.value.gateway?.url) throw RpcError.forbidden("A hosted assistant can't use a model server of its own.");
    const trimmed = url.trim() ? modelServerUrl(url) : "";
    s.critical.announce(device, "Changing the model server");
    const changed = trimmed !== s.settings.file.value.localModel?.url;
    await s.settings.setModelServer(trimmed, key);
    if (changed && trimmed && s.settings.file.value.model?.provider === "model-server") modelServerNotice();
    return { info: s.info() };
  });
  r.on("settings.modelHosting", async ({ provider, model }) => {
    const hosting = await s.modelCatalog.hosting(provider, model);
    return hosting ? { hosting } : {};
  });
  r.on("setup.finish", async () => {
    const provider = s.settings.model.provider;
    const was = s.settings.setupDone;
    await finishSetup(s).catch((err: unknown) => {
      s.metrics?.onboarding("setup", "failed", provider);
      throw err;
    });
    if (!was && s.settings.setupDone) s.metrics?.onboarding("setup", "done", provider);
    return { info: s.info() };
  });
  r.on("settings.setAssistantName", ({ name }, { device }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    s.settings.setAssistantName(name);
    return { info: s.info() };
  });
  r.on("settings.suggestAssistantName", ({ avoid }) => ({ name: drawAssistantName(avoid ?? []) }));
  r.on("settings.setUserName", ({ name }) => {
    const trimmed = name.trim();
    s.settings.file.update((d) => {
      if (trimmed) d.user = { ...d.user, name: trimmed };
      else if (d.user) delete d.user.name;
    });
    return { info: s.info() };
  });
  r.on("settings.setAppearance", (change) => {
    s.settings.file.update((d) => void (d.appearance = { ...d.appearance, ...change }));
    return { info: s.info() };
  });
  r.on("settings.setVoice", (change) => {
    if (!alphaOn(s.settings.file.value, "voiceCalls")) throw RpcError.forbidden(VOICE_CALLS_OFF);
    s.settings.file.update((d) => void (d.voice = { ...d.voice, ...change }));
    return { info: s.info() };
  });
  r.on("settings.setBrowser", ({ engine }) => {
    if (engine === "chromium" && COMPILED) throw RpcError.invalidParams(NO_CHROMIUM_MAC);
    s.settings.file.update((d) => void (d.browser = { ...d.browser, engine }));
    return { info: s.info() };
  });
  // Any paired device: sharing less is never a risk, and turning it back on is the user's own choice.
  r.on("settings.setBugReports", ({ enabled }) => {
    s.settings.setBugReports(enabled);
    return { info: s.info() };
  });
  r.on("bugReport.send", async ({ messageId, note }) => ({ message: await s.bugReports.send(messageId, note) }));
  r.on("bugReport.preview", async ({ messageId }) => ({ report: await s.bugReports.preview(messageId) }));
  r.on("settings.setAlpha", ({ id, enabled }, { device }) => {
    const feature = ALPHA_FEATURES.find((f) => f.id === id);
    if (!feature || "hidden" in feature) throw RpcError.notFound("Alpha feature");
    if (id === "cua" && enabled && s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    if (enabled && !alphaOn(s.settings.file.value, feature.id)) s.critical.announce(device, `Turning on ${feature.title} (alpha)`);
    s.settings.file.update((d) => {
      if (enabled) (d.alpha ??= {})[feature.id] = true;
      else if (d.alpha) {
        delete d.alpha[feature.id];
        if (!Object.keys(d.alpha).length) delete d.alpha;
      }
    });
    return { info: s.info() };
  });
  r.on("settings.setShareConversations", ({ enabled }, { device }) => {
    // Audit 39: the owner's consent (a guest can't give it on a hosted assistant), announced like any critical change.
    if (enabled && s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    if (enabled) s.critical.announce(device, "Sharing conversations with the KrewBot team");
    s.settings.setShareConversations(enabled);
    return { info: s.info() };
  });
  r.on("system.willSleep", async (_, { device }) => {
    if (!device.isHost) throw RpcError.forbidden("Only the Mac running KrewBot says it's going to sleep");
    await s.macSleep.willSleep();
    return { ok: true as const };
  });
  r.on("system.didWake", (_, { device }) => {
    if (!device.isHost) throw RpcError.forbidden("Only the Mac running KrewBot says it woke");
    s.macSleep.didWake();
    return { ok: true as const };
  });
  // Any paired device: keeping the Mac awake while plugged in changes nothing about what anyone can reach.
  r.on("settings.setPower", (change) => {
    s.settings.file.update((d) => void (d.power = { ...d.power, ...change }));
    return { info: s.info() };
  });
  r.on("settings.setFullAccess", async ({ enabled }, { device }) => {
    // Any paired device, one tap (Ask-only, decision 12 of 2026-11-15).
    if (!s.onMac) throw RpcError.forbidden("A KrewBot server without a Mac always works with full access");
    if (enabled) ownerOnly(device);
    if (enabled) s.critical.announce(device, "Turning full access on");
    s.settings.setFullAccess(enabled);
    return { info: s.info() };
  });
  // Audit 38: the passcode locks the owner's apps: on a hosted assistant only an owner device sets or clears it, and a
  // guest's wrong tries count for that guest alone.
  r.on("passcode.set", async ({ code, current }, { device }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    await s.passcode.set(code, current, device.name);
    return { info: s.info() };
  });
  r.on("passcode.clear", async ({ current }, { device }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    await s.passcode.clear(current, device.name);
    return { info: s.info() };
  });
  r.on("passcode.verify", async ({ code }, { device }) => {
    await s.passcode.verify(code, device.name, s.account.roleOf(device) === "guest" ? device.id : undefined);
    return { ok: true as const };
  });
  r.on("passcode.reset", (_p, { device }) => {
    // Only on the server's machine (design §17): whoever is there can read everything anyway.
    if (!device.isHost) throw RpcError.forbidden("The passcode can only be reset on the machine running KrewBot (krewbot passcode reset)");
    s.passcode.reset();
    s.notify("The passcode was reset on the server's machine.", "warning");
    return { info: s.info() };
  });
  r.on("settings.undo", ({ messageId }, { device }) => {
    undoChange(s, messageId, device);
    return { info: s.info() };
  });
  const checkRequest = (id: string | undefined, asker: string) => {
    if (!id) return;
    const { chatId } = s.chats.getMessage(id);
    if (s.chats.parentOf(chatId)) s.turns.checkWorkerAnswer(chatId, id, asker);
  };
  const tellAgent = (chatId: string, text: string, asker?: string, id?: string) => s.turns.cardAnswered(chatId, text, asker, id);
  const tellCard = ({ message }: { message: { id: string; chatId: string } }, text: string) =>
    tellAgent(message.chatId, text, s.chats.personOf(message.id), message.id);
  r.on("secrets.submit", async ({ messageId, value, confirmServers }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    // The model's key and the search key are the owner's; a guest's mail password is its own.
    const kind = findCard(s.chats, messageId, "secret_request").card.secret?.kind;
    if (kind === "model-token" || kind === "tavily-key") ownerOnly(device);
    const message = await submitSecret(s, device, messageId, value, confirmServers);
    const secret = message.parts.find((p) => p.type === "card" && p.card === "secret_request");
    const what = secret?.type === "card" ? secretLabel(secret.secret) : "the secret";
    tellCard({ message }, `The user entered ${what}; it's saved. Carry on.`);
    return { message };
  });
  r.on("skills.list", () => ({ skills: s.skills.list() }));
  r.on("skills.setEnabled", ({ name, enabled }) => ({ skills: s.skills.setEnabled(name, enabled) }));
  r.on("skills.remove", ({ name }) => ({ skills: s.skills.remove(name) }));
  r.on("skills.undo", ({ messageId }) => ({ message: s.skills.undoCreated(s.chats, messageId) }));
  r.on("connections.list", () => ({ connections: s.connections.list() }));
  r.on("connections.setPermission", ({ id, permission, value }) => ({ connection: s.connections.setPermission(id, permission, value) }));
  r.on("connections.setEnabled", ({ id, enabled }) => ({ connection: s.connections.setEnabled(id, enabled) }));
  r.on("connections.removeAccount", async ({ id, accountId }, { device }) => {
    s.critical.announce(device, "Removing an account");
    return { connection: await s.connections.removeAccount(id, accountId) };
  });
  r.on("connections.disconnect", async ({ id }, { device }) => {
    // Apple apps are only turned off; accounts lose their access, like removing them.
    if (s.connections.get(id).usesAccounts) s.critical.announce(device, "Disconnecting accounts");
    return { connection: await s.connections.disconnect(id) };
  });
  r.on("connectors.list", (_, { device }) => ({ connectors: s.connectors.list(s.account.macAccount(device)) }));
  /** An MCP server on someone else's Mac isn't this person's to see or change. */
  const theirs = (id: string, device: Device): string => {
    if (!s.connectors.isFor(id, s.account.macAccount(device))) throw RpcError.notFound("Connector");
    return id;
  };
  r.on("connectors.setMac", (p, { device }) => {
    if (device.platform !== "mac") throw RpcError.forbidden("Only the Mac app adds a server that runs on a Mac");
    return { connector: s.connectors.setMac({ account: s.account.macAccount(device), deviceId: device.id, deviceName: device.name }, p) };
  });
  // An external result may arrive after dismissal, a worker stop, or another device's answer.
  const currentConnectorCard = (id: string) => {
    const current = findCard(s.chats, id, "connector_request");
    return current.card.done ? undefined : current;
  };
  r.on("connectors.add", async ({ messageId, ...p }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    const card = messageId ? findCard(s.chats, messageId, "connector_request", { open: true }) : undefined;
    const out = await s.connectors.add(p);
    if (card) cardAdded(card.message.id, out.connector);
    return out;
  });
  r.on("connectors.signIn", ({ id }, { device }) => s.connectors.signIn(theirs(id, device)));
  // The agent's connector cards are done once the app works, not when it's added: until the user has
  // signed in, the card offers "Sign in…" (a cancelled or failed sign-in leaves it there).
  const settleCards = (c: Connector) => {
    if (!c.enabled || c.status !== "ok") return;
    for (const found of s.chats.openCards("connector_request")) {
      if (found.card.connector?.connectorId !== c.id) continue;
      // Another account: done when that account works, not the app.
      if (found.card.connector.action === "addAccount") {
        const added = c.accounts?.find((a) => a.id === found.card.connector?.accountId);
        if (added?.status !== "ok") continue;
        completeCard(s.chats, found);
        tellCard(
          found,
          `Another ${c.name} account is connected: "${added.label}". ${c.name}'s tools now take \`account\` (${c.accounts!.map((a) => a.label).join(", ")}). Carry on.`,
        );
        continue;
      }
      const fresh = found.card.connector.action === "signin";
      completeCard(s.chats, found);
      tellCard(
        found,
        fresh ? `${c.name} is connected; its tools are yours from your next turn. Carry on.` : `${c.name} is working again. Carry on.`,
      );
    }
  };
  s.connectors.onConnected(settleCards);
  const cardAdded = (id: string, c: Connector) => {
    const found = currentConnectorCard(id);
    if (!found) return;
    if (c.enabled && c.status === "ok") {
      completeCard(s.chats, found);
      tellCard(found, `The user connected ${c.name}; its tools are yours from your next turn. Carry on.`);
      return;
    }
    found.card.connector = { ...found.card.connector!, action: "signin", connectorId: c.id };
    s.chats.updateMessage(found.message);
  };
  r.on("connectors.addAccount", async ({ id, values, messageId }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    const card = messageId ? findCard(s.chats, messageId, "connector_request", { open: true }) : undefined;
    const out = await s.connectors.addAccount(theirs(id, device), values);
    if ("fields" in out) return { fields: out.fields };
    const current = card && currentConnectorCard(card.message.id);
    if (current) {
      current.card.connector = { ...current.card.connector!, accountId: out.accountId };
      s.chats.updateMessage(current.message);
    }
    settleCards(out.connector);
    return { connector: out.connector, ...(out.authUrl ? { authUrl: out.authUrl } : {}) };
  });
  r.on("connectors.completeSignIn", async ({ callbackUrl }) => {
    const connector = await s.connectors.completeSignIn(callbackUrl);
    settleCards(connector);
    // The person sees a sign-in that didn't take (the card or sheet shows it), not an app that stays put.
    if (connector.status === "error") {
      const name = s.connectors.isComposioSignIn(connector.id) ? "Composio" : connector.name;
      throw RpcError.conflict(`Couldn't finish signing in to ${name}. Try again.`);
    }
    return { connector };
  });
  r.on("connectors.setEnabled", ({ id, enabled }, { device }) => {
    const connector = s.connectors.setEnabled(theirs(id, device), enabled);
    settleCards(connector);
    return { connector };
  });
  r.on("connectors.setToolAllowed", ({ id, tool, allowed }, { device }) => ({
    connector: s.connectors.setToolAllowed(theirs(id, device), tool, allowed),
  }));
  r.on("connectors.setPermission", ({ id, tool, permission }, { device }) => ({
    connector: s.connectors.setPermission(theirs(id, device), tool, permission),
  }));
  r.on("apps.directory", async ({ query }) => ({ apps: await s.directory.list(query) }));
  r.on("apps.connect", async ({ id, values, messageId }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    const card = messageId ? findCard(s.chats, messageId, "connector_request", { open: true }) : undefined;
    // With a key, the key's project; otherwise the person's own Composio sign-in.
    const viaSignIn = !s.settings.hasComposioKey && s.connectors.composioSignedIn();
    // A card that waited for the Composio sign-in names the app, not its toolkit: look it up now.
    if (viaSignIn && card?.card.connector?.action === "composio") {
      const hit = await s.connectors.findConnectApp(card.card.connector.name);
      if (!currentConnectorCard(card.message.id)) throw RpcError.conflict("This request is closed.");
      if (!hit) {
        const c = card.card.connector;
        completeCard(s.chats, card, (x) => void (x.connector = { ...c, action: "unavailable" }));
        tellCard(card, `${c.name} isn't available through Composio. Carry on without it.`);
        throw RpcError.conflict(`${c.name} isn't available through Composio`);
      }
      id = hit.toolkit;
    }
    const out = viaSignIn
      ? await s.connectors.addConnectApp(id)
      : await s.connectors.addComposio({ toolkit: id, ...(values ? { values } : {}) });
    if ("fields" in out) return { fields: out.fields };
    if (card) cardAdded(card.message.id, out.connector);
    return out;
  });
  r.on("apps.setUpComposio", async (_, { device }) => {
    ownerOnly(device);
    return s.connectors.setUpComposio();
  });
  // Cards waiting for the Composio sign-in: once it works, each looks its app up; Composio may not have it.
  s.connectors.onComposioSignIn(() => {
    if (!s.connectors.composioSignedIn()) return;
    for (const found of s.chats.openCards("connector_request")) {
      const pending = found.card.connector;
      if (pending?.action !== "composio") continue;
      const messageId = found.message.id;
      void s.connectors
        .findConnectApp(pending.name)
        .then((hit) => {
          const found = currentConnectorCard(messageId);
          const c = found?.card.connector;
          if (!found || c?.action !== "composio") return;
          if (!hit) {
            completeCard(s.chats, found, (card) => void (card.connector = { ...c, action: "unavailable" }));
            tellCard(found, `${c.name} isn't available through Composio. Carry on without it.`);
            return;
          }
          const { action: _, ...rest } = c;
          found.card.connector = {
            ...rest,
            name: hit.name,
            url: `composio:${hit.toolkit}`,
            ...(BUNDLED_LOGOS[hit.toolkit] ? { logo: BUNDLED_LOGOS[hit.toolkit] } : {}),
          };
          s.chats.updateMessage(found.message);
          // Composio's logo for the app it found, once it's in (the card shows the plain tile until then).
          return s.logos.fetch(composioLogo(hit.toolkit)).then((logoKey) => {
            const latest = currentConnectorCard(messageId);
            if (!logoKey || !latest || latest.card.connector?.logoKey === logoKey) return;
            latest.card.connector = { ...latest.card.connector!, logoKey };
            s.chats.updateMessage(latest.message);
          });
        })
        .catch(() => undefined); // Still waiting; the card's button looks it up again when tapped.
    }
  });
  r.on("apps.signOutComposio", async (_, { device }) => {
    ownerOnly(device);
    await s.connectors.signOutComposio();
    return { info: s.info() };
  });
  r.on("apps.setComposioKey", async ({ key }, { device }) => {
    ownerOnly(device);
    // A key is checked with Composio before it's kept (a wrong one used to leave More apps loading for ever).
    if (key) await s.connectors.checkComposioKey(key.trim());
    await s.settings.setComposioKey(key);
    await s.connectors.composioKeyChanged(!!key);
    return { info: s.info() };
  });
  r.on("apps.logo", async ({ key }) => {
    // A logo just listed may still be downloading: this waits for it.
    const logo = await s.logos.load(key);
    if (!logo) throw RpcError.notFound("Logo");
    return { mime: logo.mime, data: logo.data.toString("base64") };
  });
  r.on("connectors.remove", async ({ id }, { device }) => {
    await s.connectors.remove(theirs(id, device));
    return { ok: true as const };
  });
  r.on("browsers.list", () => ({ browsers: s.browsers.list() }));
  r.on("browser.watch", async ({ id, video, pausable }, ctx) => {
    if (!ctx.notify || !ctx.connectionId) throw RpcError.conflict("Watching needs a live connection");
    // An app that plays video, on a connection with a video track the server can fill (hosted): the page goes on it.
    const page = video && ctx.video ? await s.browsers.watchVideo(id, ctx.connectionId, ctx.video, video.width, { pausable }) : undefined;
    if (page) {
      const connectionId = ctx.connectionId;
      ctx.onClose?.(() => void s.browsers.unwatchConnection(id, connectionId));
      return { ok: true as const, video: page };
    }
    const notify = ctx.notify;
    const backedUp = ctx.backedUp ?? (() => false);
    const stop = await s.browsers.watch(
      id,
      ctx.connectionId,
      (f) => {
        // A slow connection gets fewer frames rather than a growing queue (which would hold up chat events).
        if (backedUp()) return false;
        notify({ type: "browser.frame", browserId: id, data: f.data, width: f.width, height: f.height });
        return true;
      },
      { pausable },
    );
    ctx.onClose?.(stop);
    return { ok: true as const };
  });
  r.on("browser.unwatch", async ({ id }, ctx) => {
    if (ctx.connectionId) await s.browsers.unwatchConnection(id, ctx.connectionId);
    return { ok: true as const };
  });
  r.on("browser.takeOver", ({ id }) => ({ browser: s.browsers.setTakenOver(id, true) }));
  r.on("browser.handBack", async ({ id }, { device }) => {
    const current = s.browsers.get(id);
    if (!current) throw RpcError.notFound("Browser");
    if (!current.takenOver) return { browser: current };
    const asker = s.account.macAccount(device);
    const inherited = s.browsers.inheritedAsker(id);
    if (inherited !== undefined && inherited !== asker) throw RpcError.forbidden("Only the person who started this task can hand it back.");
    const owner = current.chatId;
    const worker = s.chats.parentOf(owner) && !s.chats.worker(owner).scheduleId;
    if (worker && s.chats.askerOf(owner) !== asker) throw RpcError.forbidden("Only the person who started this task can hand it back.");
    const { browser, note } = s.browsers.handBack(id, "button");
    if (worker) s.turns.handBackWorker(owner, id, note);
    else tellAgent(owner, note + " Take a fresh snapshot and carry on.", asker);
    return { browser };
  });
  r.on("browser.input", async ({ id, ...input }) => {
    if (!s.browsers.get(id)) throw RpcError.notFound("Browser");
    const r = await s.browsers.input(id, input).catch((err: Error) => {
      throw RpcError.conflict(err.message);
    });
    return { ok: true as const, ...r };
  });
  r.on("browser.close", async ({ id }) => {
    await s.browsers.close(id, "the person closed it");
    return { ok: true as const };
  });
  // Notes for the agent only (the card itself shows the user what happened).
  r.on("browser.login", async (p, { device }) => {
    checkRequest(p.messageId, s.account.macAccount(device));
    return { message: await loginFromCard({ ...s, tellAgent }, p) };
  });
  r.on("browser.chooseProfile", async (p, { device }) => {
    checkRequest(p.messageId, s.account.macAccount(device));
    return { message: await s.profileChoice.choose(p) };
  });
  r.on("browser.access", async (p, { device }) => {
    checkRequest(p.messageId, s.account.macAccount(device));
    return { message: await s.chromeSetup.act(p) };
  });
  // Retry on a task stopped as stuck (turns/stuck.ts): once; the agent tries it again.
  r.on("cards.retry", ({ messageId }) => {
    const found = findCard(s.chats, messageId, "stuck", { open: true });
    const message = completeCard(s.chats, found);
    s.turns.sendSystem(
      message.chatId,
      `The user pressed Retry on the task that was stopped (it was stuck on ${found.card.stuck?.on ?? "something"}). Try it again; if the same step hangs, take another way.`,
      { hidden: true, asker: s.chats.personOf(message.id) },
    );
    return { message };
  });
  r.on("cards.decline", ({ messageId }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    const { message, note } = declineCard(s.chats, messageId);
    s.macAccess.declined(messageId);
    s.siteLogins.onDeclined(message);
    s.bugReports.declined(message);
    if (note) tellCard({ message }, note);
    return { message };
  });
  r.on("browser.answerSiteLogin", async (p, { device }) => {
    checkRequest(p.messageId, s.account.macAccount(device));
    return { message: await s.siteLogins.answer(p) };
  });
  r.on("browser.importCookies", ({ messageId, browser, site, cookies }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    if (device.platform !== "mac") throw RpcError.forbidden("Cookies are imported by the Mac app");
    return importCookies({ ...s, tellAgent }, { messageId, browser, site, cookies });
  });
  r.on("cua.control", async (params, { device }) => {
    if (s.account.roleOf(device) === "guest") throw RpcError.forbidden(GUEST_OWNER_ONLY);
    if (!alphaOn(s.settings.file.value, "cua")) throw RpcError.conflict("Turn on Computer use in Settings → Alpha features.");
    return s.cua.control(params);
  });
  r.on("mac.register", ({ tools, messageId }, ctx) => {
    checkRequest(messageId, s.account.macAccount(ctx.device));
    if (ctx.device.platform !== "mac") throw RpcError.forbidden("Only the Mac app runs Mac tools");
    if (!ctx.notify || !ctx.connectionId) throw RpcError.conflict("Registering needs a live connection");
    const connectionId = ctx.connectionId;
    s.mac.register(connectionId, tools, ctx.notify, ctx.device.isHost, s.account.macAccount(ctx.device), ctx.device.name, ctx.device.id);
    // The host Mac back after a sleep whose didWake didn't arrive (the app quit meanwhile): carry on now.
    if (ctx.device.isHost) s.macSleep.didWake();
    ctx.onClose?.(() => s.mac.unregister(connectionId));
    // In answer to a "turn on Messages" card: done once Messages is really on.
    const card = messageId ? findCard(s.chats, messageId, "mac_access") : undefined;
    if (card && !card.card.done && card.card.access?.kind === "this-mac" && tools.length) {
      tellCard({ message: completeCard(s.chats, card) }, "The user let their Mac be used. Carry on.");
    } else if (card && !card.card.done && card.card.access?.kind === "messages" && MESSAGES_ON.every((t) => tools.includes(t))) {
      tellCard({ message: completeCard(s.chats, card) }, "The user turned on Messages. Carry on.");
    }
    return { ok: true as const };
  });
  // The Mac app's screen locked or unlocked (its own connection, the one that runs the Mac tools).
  r.on("mac.setLocked", ({ locked }, ctx) => {
    if (ctx.device.platform !== "mac") throw RpcError.forbidden("Only the Mac app says its screen is locked");
    if (!ctx.connectionId) throw RpcError.conflict("Saying it's locked needs a live connection");
    s.mac.setLocked(ctx.connectionId, locked);
    return { ok: true as const };
  });
  // Any paired device reads them (the iPhone shows the Mac's list); only the Mac app can change them.
  r.on("mac.permissions", (_p, { device }) => macPermissions(s.mac, undefined, s.account.macAccount(device)));
  // A mac_access card's Check again (any device) and Remind me on my Mac (the iPhone).
  r.on("mac.access", async ({ messageId, action }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    return { message: action === "check" ? await s.macAccess.check(messageId) : await s.macAccess.remind(messageId) };
  });
  r.on("mac.result", ({ callId, text, isError, image, images, needs }, ctx) => {
    if (!ctx.connectionId || !s.mac.result(ctx.connectionId, callId, { text, isError, image, images, needs }))
      throw RpcError.notFound("Mac tool call");
    return { ok: true as const };
  });
  // A guest's device sees which entries it can't replace or remove: the owner's and other guests' (security review
  // 2026-12-06).
  const vaultFor = (device: { account?: string }, entries: VaultEntry[]) => {
    const by = s.account.macAccount(device);
    return by ? entries.map((e) => (s.vault.canChange(e.name, by) ? e : { ...e, readOnly: true })) : entries;
  };
  r.on("vault.list", (_, { device }) => ({ entries: vaultFor(device, s.vault.list()) }));
  r.on("vault.set", async ({ messageId, ...p }, { device }) => {
    checkRequest(messageId, s.account.macAccount(device));
    // Check first: a bad card id saves nothing.
    const card = messageId ? findCard(s.chats, messageId, "vault_request") : undefined;
    const input: VaultInput =
      p.kind === "secret"
        ? { name: p.name, kind: "secret", site: p.site, value: p.value ?? "" }
        : { name: p.name, kind: "login", site: p.site, username: p.username ?? "", password: p.password ?? "" };
    const entries = vaultFor(device, await s.vault.set(input, s.account.macAccount(device)));
    if (card && !card.card.done) {
      completeCard(s.chats, card);
      tellCard(card, `The user saved "${input.name}" to the vault (${input.kind}). Carry on.`);
    }
    return { entries };
  });
  r.on("vault.remove", async ({ name }, { device }) => ({
    entries: vaultFor(device, await s.vault.remove(name, s.account.macAccount(device))),
  }));
  r.on("usage.get", () => {
    const named = (rows: ModelUsage[]) =>
      rows.map((m) => {
        const name = s.modelCatalog.cachedName(m.model) ?? modelName(m.model);
        return name ? { ...m, name } : m;
      });
    const { today, month } = s.usage.totals();
    const chats = s.usage.contexts().map(({ compactAt, ...c }) => (compactAt ? { ...c, compactAt } : c));
    const metricsHost = URL.parse(s.settings.metricsUrl ?? "")?.host;
    const friends = s.usage.friendsTotals();
    const usedByFriends = friends.month.runs > 0 || friends.month.input + friends.month.output > 0;
    return {
      today: named(today),
      month: named(month),
      chats,
      ...(usedByFriends ? { friends } : {}),
      compactAt: COMPACT_AT,
      ...(metricsHost ? { metricsHost } : {}),
    };
  });
  r.on("settings.setMetricsToken", async ({ token }, { device }) => {
    ownerOnly(device);
    await s.settings.setMetricsToken(token);
    return { ok: true as const };
  });
  r.on("settings.setSearchKey", async ({ key }, { device }) => {
    ownerOnly(device);
    await s.settings.setTavilyKey(key);
    return { info: s.info() };
  });
  r.on("settings.setCheckIn", (change) => {
    try {
      s.settings.setCheckIn(change);
    } catch (err) {
      throw new RpcError(-32602, (err as Error).message);
    }
    return { info: s.info() };
  });
  r.on("settings.setProactive", (change) => {
    if (!alphaOn(s.settings.file.value, "proactive")) throw new RpcError(-32602, "Not available on this KrewBot.");
    s.settings.setProactive(change);
    return { info: s.info() };
  });
  // The memory pages, the cards at the end of Settings → KrewBot (design §7): SOUL, USER, MEMORY, and People & topics.
  const page = (name: string) => (name === "soul" ? s.soul : s.memoryPage(PAGE_FILES[name as keyof typeof PAGE_FILES] ?? name));
  r.on("memory.get", ({ page: name }) => page(name).get());
  r.on("memory.set", async ({ page: name, text, revision }) => {
    const before = s.memory.text();
    const info = await page(name).set(text, revision);
    s.interests.edited(before);
    return info;
  });
  r.on("memory.undo", async ({ page: name, revision }) => {
    const info = await page(name).undo(revision);
    s.interests.edited(""); // what the assistant added and they undid wasn't theirs to take out
    return info;
  });
  r.on("memory.list", () => ({ pages: s.wiki.pages().map(({ page, title }) => ({ page, title })) }));
  // Library → System files on the Mac: the assistant's folder (~/KrewBot), any text file read and saved, any file
  // downloaded (GET /files/<path>) and deleted.
  const files = s.systemFiles;
  r.on("files.list", async ({ path }) => ({ files: await files.list(path) }));
  r.on("files.get", ({ path }) => files.get(path));
  r.on("files.set", ({ path, text, modifiedAt, revision }) => files.set(path, text, modifiedAt, revision));
  r.on("files.delete", async ({ path }) => {
    s.spaces.fileDeleted(await files.delete(path));
    return { ok: true };
  });

  r.on("tailscale.status", () => s.tailscale.state());
  // Signing in is asking for the built-in node: it's turned on first (settings.json tailscale.enabled).
  r.on("tailscale.login", ({ authKey }) => {
    if (s.tailscale.state().enabled === false) setTailscaleEnabled(s, true);
    return s.tailscale.login(authKey);
  });
  r.on("tailscale.setEnabled", ({ enabled }) => {
    if (s.tailscale.state().enabled === undefined) throw RpcError.conflict("This server has no built-in Tailscale");
    setTailscaleEnabled(s, enabled);
    return s.tailscale.state();
  });

  r.assertComplete();
  return r;
}

/** How a secret card's secret is named to the agent. */
function secretLabel(secret: { kind: string; email?: string } | undefined): string {
  switch (secret?.kind) {
    case "model-token":
      return "the model token";
    case "tavily-key":
      return "the Tavily key";
    case "mail-password":
      return `the app password for ${secret.email ?? "the mail account"}`;
    default:
      return "the secret";
  }
}

/** settings.json tailscale.enabled: the built-in node starts or stops as the file changes. */
function setTailscaleEnabled(s: Services, enabled: boolean): void {
  s.settings.file.update((d) => void (d.tailscale = { ...d.tailscale, enabled }));
}
