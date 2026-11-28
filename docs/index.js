(function () {
  const { findByProps, findByStoreName } = vendetta.metro;
  const { React, ReactNative, clipboard } = vendetta.metro.common;
  const { before, after } = vendetta.patcher;
  const { storage } = vendetta.plugin;
  const { useProxy } = vendetta.storage;
  const { Forms } = vendetta.ui.components;
  const { FormSection, FormInput, FormText } = Forms;
  const { getAssetIDByName } = vendetta.ui.assets;
  const { showToast } = vendetta.ui.toasts;
  const { findInReactTree } = vendetta.utils;
  const { ScrollView, Linking } = ReactNative;

  const ChannelStore = findByStoreName("ChannelStore");
  const UserStore = findByStoreName("UserStore");
  const GuildMemberStore = findByStoreName("GuildMemberStore");
  const RestAPI = findByProps("getAPIBaseURL", "get");
  const LazyActionSheet = findByProps("openLazy", "hideActionSheet");
  const Router = findByProps("transitionTo", "transitionToGuild");

  const h = React.createElement;
  const THREAD_TYPES = [10, 11, 12];
  const unpatches = [];
  const guildCache = new Map();

  function ensureDefaults() {
    storage.threadChannelId ??= "";
    storage.pingText ??= "";
    storage.pingDelayMs ??= 500;
  }

  function toast(msg) {
    try {
      showToast(String(msg), getAssetIDByName("ic_message"));
    } catch (e) {
      console.log("[PingInThread]", msg);
    }
  }

  function copyWithToast(text, msg) {
    try {
      clipboard.setString(text);
      toast(msg);
    } catch (e) {
      toast("Couldn't copy to the clipboard");
    }
  }

  const norm = (s) => String(s ?? "").toLowerCase();
  const st = (res) => String(res?.status ?? "?");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function safeGet(url, query) {
    try {
      return await RestAPI.get({ url, query });
    } catch (e) {
      const status = e?.status ?? e?.response?.status ?? "ERR";
      console.log(`[PingInThread] GET ${url} failed (${status})`);
      return { status, body: e?.body ?? null, error: true };
    }
  }

  async function getChannelInfo(channelId) {
    const local = ChannelStore.getChannel(channelId);
    if (local) return { parent_id: local.parent_id, type: local.type, name: local.name };
    const res = await safeGet(`/channels/${channelId}`);
    const ch = res?.body;
    return ch?.id ? { parent_id: ch.parent_id, type: ch.type, name: ch.name } : null;
  }

  function getNeedles(guildId, user) {
    let nick;
    try {
      nick = GuildMemberStore.getNick(guildId, user.id) ?? undefined;
    } catch (e) {}
    return [user.username, user.globalName, user.global_name, nick, user.id]
      .filter(Boolean)
      .map(norm);
  }

  async function findThread(guildId, parentId, userIn, diag) {
    let user = userIn;
    try {
      const real = UserStore.getUser(user.id);
      if (real?.username)
        user = { ...user, username: real.username, globalName: real.globalName ?? user.globalName };
    } catch (e) {}

    diag.push(`@username=${user.username} display=${user.globalName ?? user.global_name ?? "?"}`);

    const clean = (s) => norm(s).replace(/[^a-z0-9À-￿]/g, "");
    const needles = getNeedles(guildId, user).map(clean).filter((n) => n.length >= 3);
    const nameMatches = (t) => {
      const name = clean(t?.name);
      return !!name && needles.some((n) => name === n || (n.length >= 5 && name.includes(n)));
    };
    const stripEdge = (s) => s.replace(/^[^\w]+|[^\w]+$/g, "");
    const searchNames = [
      ...new Set(
        [user.username, user.globalName ?? user.global_name]
          .filter(Boolean)
          .map((s) => stripEdge(String(s)))
          .filter((s) => s.length >= 2)
      ),
    ];

    // 1) channels already known locally
    try {
      const all = Object.values(ChannelStore.getMutableGuildChannelsForGuild?.(guildId) ?? {});
      diag.push(`local channels: ${all.length}`);
      const t = all.find((c) => c?.parent_id === parentId && nameMatches(c));
      if (t) return t.id;
    } catch (e) {}

    // 2) thread search by name, active then archived
    for (const archived of [false, true]) {
      for (const q of searchNames) {
        const res = await safeGet(`/channels/${parentId}/threads/search`, {
          name: q,
          limit: 25,
          sort_by: "last_message_time",
          sort_order: "desc",
          archived,
        });
        const threads = res?.body?.threads ?? [];
        diag.push(`thread search "${q}" archived=${archived}: status ${st(res)}, ${threads.length} results`);
        const t = threads.find(nameMatches);
        if (t) return t.id;
      }
    }

    // 3) page through archived threads
    for (const kind of ["public", "private"]) {
      let beforeTs;
      for (let page = 0; page < 10; page++) {
        const query = { limit: 100 };
        if (beforeTs) query.before = beforeTs;
        const res = await safeGet(`/channels/${parentId}/threads/archived/${kind}`, query);
        const threads = res?.body?.threads ?? [];
        if (page === 0) diag.push(`archived ${kind}: status ${st(res)}, ${threads.length} on page 1`);
        const t = threads.find(nameMatches);
        if (t) return t.id;
        if (!res?.body?.has_more || !threads.length) break;
        beforeTs = threads[threads.length - 1]?.thread_metadata?.archive_timestamp;
        if (!beforeTs) break;
      }
    }

    // 4) all active threads in the server
    const active = await safeGet(`/guilds/${guildId}/threads/active`);
    const activeThreads = active?.body?.threads ?? [];
    diag.push(`active threads: status ${st(active)}, ${activeThreads.length} results`);
    const a = activeThreads.find((t) => t.parent_id === parentId && nameMatches(t));
    if (a) return a.id;

    // 5) message search for mentions of the user
    for (const withChannel of [true, false]) {
      const query = { mentions: user.id, include_nsfw: true };
      if (withChannel) query.channel_id = parentId;

      let res = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        res = await safeGet(`/guilds/${guildId}/messages/search`, query);
        if (res?.status === 202) {
          await sleep((res.body?.retry_after ?? 1) * 1000);
          continue;
        }
        break;
      }
      const hits = (res?.body?.messages ?? []).flat();
      diag.push(`message search${withChannel ? " in channel" : ""}: status ${st(res)}, ${hits.length} hits`);

      for (const m of hits) {
        if (m.thread?.id && nameMatches(m.thread)) return m.thread.id;
      }
      for (const m of hits.slice(0, 10)) {
        const info = await getChannelInfo(m.channel_id);
        if (
          m.channel_id !== parentId &&
          info?.parent_id === parentId &&
          THREAD_TYPES.includes(info.type) &&
          nameMatches(info)
        ) {
          return m.channel_id;
        }
        if (m.channel_id === parentId) {
          // forum posts: the thread id equals its starter message id
          const startInfo = await getChannelInfo(m.id);
          if (
            startInfo &&
            startInfo.parent_id === parentId &&
            THREAD_TYPES.includes(startInfo.type) &&
            nameMatches(startInfo)
          )
            return m.id;
        }
      }
    }

    return null;
  }

  // ---- multi-server: the setting can hold one thread channel per server ----
  async function getChannelGuild(channelId) {
    if (guildCache.has(channelId)) return guildCache.get(channelId);
    let guild;
    try {
      const local = ChannelStore.getChannel(channelId);
      if (local?.guild_id) guild = local.guild_id;
    } catch (e) {}
    if (!guild) {
      const res = await safeGet(`/channels/${channelId}`);
      if (res?.body?.guild_id) guild = res.body.guild_id;
    }
    if (guild) guildCache.set(channelId, guild);
    return guild;
  }

  // accepts "channelId" or "serverId:channelId", separated by commas, spaces or new lines
  function parseChannelEntries(raw) {
    const out = [];
    for (const tok of String(raw ?? "").split(/[\s,;]+/)) {
      if (!tok) continue;
      const pair = /^(\d{15,25})[:=](\d{15,25})$/.exec(tok);
      if (pair) out.push({ guildId: pair[1], channelId: pair[2] });
      else if (/^\d{15,25}$/.test(tok)) out.push({ channelId: tok });
    }
    return out;
  }

  async function resolveParentId(guildId, raw, diag) {
    const entries = parseChannelEntries(raw);
    diag.push(`configured thread channels: ${entries.length}`);

    for (const e of entries) if (e.guildId === guildId) return e.channelId;

    const unresolved = [];
    for (const e of entries) {
      if (e.guildId) continue;
      const g = await getChannelGuild(e.channelId);
      diag.push(`  channel ${e.channelId} -> server ${g ?? "?"}`);
      if (g === guildId) return e.channelId;
      if (!g) unresolved.push(e);
    }

    if (entries.length === 1 && unresolved.length === 1) return unresolved[0].channelId;
    return null;
  }

  function openChannel(guildId, channelId) {
    try {
      if (Router?.transitionToGuild) {
        Router.transitionToGuild(guildId, channelId);
        return true;
      }
      if (Router?.transitionTo) {
        Router.transitionTo(`/channels/${guildId}/${channelId}`);
        return true;
      }
    } catch (e) {
      console.log("[PingInThread] router failed", e);
    }
    try {
      Linking.openURL(`https://discord.com/channels/${guildId}/${channelId}`);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function pingInThread(threadId, user) {
    try {
      const extra = String(storage.pingText ?? "").trim();
      const delay = Math.max(0, Number(storage.pingDelayMs) || 0);
      if (delay) await sleep(delay);
      await RestAPI.post({
        url: `/channels/${threadId}/messages`,
        body: {
          content: `<@${user.id}>${extra ? " " + extra : ""}`,
          nonce: String((Date.now() - 1420070400000) * 4194304),
          allowed_mentions: { parse: ["users"] },
        },
      });
    } catch (e) {
      const msg = String(e?.body?.message ?? e?.message ?? e);
      console.log("[PingInThread] ping failed:", msg);
      toast("Ping in thread: couldn't send the ping (" + msg + ")");
    }
  }

  async function pingUserThread(guildId, user) {
    const raw = storage.threadChannelId;
    if (!raw || !String(raw).trim()) {
      toast("Ping in thread: set the thread channel ID(s) in the plugin settings");
      return;
    }

    const diag = [];
    try {
      const parentId = await resolveParentId(guildId, raw, diag);
      if (!parentId) {
        const report = `[PingInThread] No thread channel configured for server ${guildId}\n` + diag.join("\n");
        console.log(report);
        copyWithToast(report, "Ping in thread: no thread channel set for this server (debug info copied)");
        return;
      }

      const threadId = await findThread(guildId, parentId, user, diag);
      if (!threadId) {
        const report =
          `[PingInThread] No thread for ${user.username} (${user.id})\n` +
          `guild ${guildId}, thread channel ${parentId}\n` +
          diag.join("\n");
        console.log(report);
        copyWithToast(report, `No thread for ${user.username} (debug info copied)`);
        return;
      }

      const info = await getChannelInfo(threadId);
      toast(`Thread: ${info?.name ?? threadId}`);

      if (!openChannel(guildId, threadId)) {
        copyWithToast(
          `https://discord.com/channels/${guildId}/${threadId}`,
          "Couldn't open it in-app, thread link copied"
        );
      }

      await pingInThread(threadId, user);
    } catch (err) {
      const report = `[PingInThread] Error: ${String(err)}\n${diag.join("\n")}`;
      console.log(report);
      copyWithToast(report, "Ping in thread failed (details copied)");
    }
  }

  // ---- message long-press menu ----
  function patchActionSheet() {
    unpatches.push(
      before("openLazy", LazyActionSheet, ([component, key, msg]) => {
        const message = msg?.message;
        if (key !== "MessageLongPressActionSheet" || !message) return;

        component.then((instance) => {
          const unpatch = after("default", instance, (_, comp) => {
            React.useEffect(() => () => { unpatch(); }, []);

            const author = message.author;
            const guildId = message.guild_id ?? ChannelStore.getChannel(message.channel_id)?.guild_id;
            if (!guildId || !author?.id) return;

            const buttons = findInReactTree(
              comp,
              (x) => Array.isArray(x) && x[0]?.type?.name === "ButtonRow"
            );
            if (!buttons) return;

            const ButtonRow = buttons[0].type;
            buttons.splice(
              1,
              0,
              h(ButtonRow, {
                message: "Ping in thread",
                iconSource: getAssetIDByName("ic_message"),
                onPress: () => {
                  try {
                    LazyActionSheet.hideActionSheet();
                  } catch (e) {}
                  pingUserThread(guildId, author);
                },
              })
            );
          });
        });
      })
    );
  }

  function Settings() {
    useProxy(storage);
    ensureDefaults();
    return h(
      ScrollView,
      null,
      h(
        FormSection,
        { title: "Ping in thread" },
        h(FormInput, {
          title: "Thread channel ID(s)",
          placeholder: "One per server, comma separated (or serverId:channelId)",
          value: storage.threadChannelId,
          onChange: (v) => (storage.threadChannelId = v),
          multiline: true,
        }),
        h(FormInput, {
          title: "Text after the ping (optional)",
          placeholder: "Leave empty to send just the ping",
          value: storage.pingText,
          onChange: (v) => (storage.pingText = v),
          multiline: true,
        }),
        h(FormInput, {
          title: "Delay before pinging (ms)",
          value: String(storage.pingDelayMs),
          onChange: (v) => (storage.pingDelayMs = Number(v.replace(/\D/g, "")) || 0),
          keyboardType: "numeric",
        }),
        h(
          FormText,
          { style: { padding: 16 } },
          "Long-press a message and choose \"Ping in thread\" to open that author's thread and ping them in it."
        )
      )
    );
  }

  return {
    onLoad() {
      ensureDefaults();
      patchActionSheet();
    },
    onUnload() {
      unpatches.forEach((u) => u());
      unpatches.length = 0;
      guildCache.clear();
    },
    settings: Settings,
  };
})()
