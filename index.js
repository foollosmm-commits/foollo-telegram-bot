import { Telegraf, Markup } from "telegraf";

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) throw new Error("Missing BOT_TOKEN env var");

const COOLDOWN_HOURS = Number(process.env.COOLDOWN_HOURS || 10);
const COOLDOWN_MS = COOLDOWN_HOURS * 60 * 60 * 1000;

// ====== تخزين مؤقت للتست ======
const links = new Map(); // telegramId -> { username, verified: true, userId: string }
const pendingActivation = new Map(); // telegramId -> { username, code, expiresAt, tries }
const cooldown = new Map(); // key = `${userId}:${orderId}` -> lastAtMs

function genCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}
function now() {
  return Date.now();
}
function remaining(ms) {
  const m = Math.ceil(ms / 60000);
  if (m <= 60) return `${m} دقيقة`;
  const h = Math.ceil(m / 60);
  return `${h} ساعة`;
}

// ====== Mock API (هنبدّله لاحقًا بـ API موقعك) ======
async function apiFindUserByUsername(username) {
  // للتست: أي username طوله 3 أو أكتر نعتبره موجود
  if (!username || username.length < 3) return null;
  return { userId: `U_${username.toLowerCase()}` };
}

async function apiSendActivationToSiteTickets(userId, code) {
  // للتست: مجرد لوج
  console.log("[MOCK] send activation code to site tickets", { userId, code });
  return true;
}

async function apiGetOrder(orderId) {
  // للتست: حالات وهمية حسب آخر رقم
  const n = Number(String(orderId).slice(-1));
  const statuses = ["pending", "inprogress", "completed", "canceled"];
  const status = statuses[isNaN(n) ? 0 : n % statuses.length];

  return {
    orderId: String(orderId),
    userId: "U_demo", // للتست
    status
  };
}

async function apiAction(orderId, action) {
  console.log("[MOCK] action", { orderId, action });
  return { ok: true, message: "تم تسجيل الطلب (تست)" };
}

// ====== UI ======
function mainMenu() {
  return Markup.keyboard([
    ["❌ إلغاء", "⚡ تسريع"],
    ["📦 تعبئة", "✅ مكتمل ولم يصل"]
  ])
    .resize()
    .oneTime(false);
}

const bot = new Telegraf(BOT_TOKEN);

bot.start(async (ctx) => {
  const tgId = String(ctx.from.id);

  const link = links.get(tgId);
  if (!link?.verified) {
    await ctx.reply(
      "أهلًا 👋\nابعت *اسم حسابك في الموقع* (username) عشان نفعّل البوت على حسابك.",
      { parse_mode: "Markdown" }
    );
    return;
  }

  await ctx.reply("تمام، اختار العملية من الأزرار 👇", mainMenu());
});

bot.on("text", async (ctx) => {
  const tgId = String(ctx.from.id);
  const text = (ctx.message.text || "").trim();

  // ====== لو متفعّل ======
  const link = links.get(tgId);
  if (link?.verified) {
    const actions = {
      "❌ إلغاء": "cancel",
      "⚡ تسريع": "speedup",
      "📦 تعبئة": "refill",
      "✅ مكتمل ولم يصل": "not_received"
    };

    // اختار عملية
    if (actions[text]) {
      ctx.session = ctx.session || {};
      ctx.session.action = actions[text];
      await ctx.reply("ابعت رقم الطلب الآن (مثال: 12345)");
      return;
    }

    // استقبال رقم طلب
    if (ctx.session?.action && /^\d+$/.test(text)) {
      const action = ctx.session.action;
      const orderId = text;

      // منع التكرار 10 ساعات
      const key = `${link.userId}:${orderId}`;
      const lastAt = cooldown.get(key);
      if (lastAt && now() - lastAt < COOLDOWN_MS) {
        const rem = COOLDOWN_MS - (now() - lastAt);
        await ctx.reply(`مينفعش تبعت على نفس الطلب دلوقتي. جرّب بعد: ${remaining(rem)}.`);
        return;
      }

      // جلب الطلب
      const order = await apiGetOrder(orderId);
      if (!order) {
        await ctx.reply("مش لاقي الطلب ده.");
        return;
      }

      // ملكية الطلب (هتتظبط لما نركب API الحقيقي)
      if (order.userId !== link.userId && link.userId !== "U_demo") {
        await ctx.reply("الطلب ده مش تابع لحسابك.");
        return;
      }

      // قواعد الحالة
      const status = order.status;
      const rules = {
        cancel: (s) => s !== "completed" && s !== "canceled",
        speedup: (s) => s === "inprogress",
        refill: (s) => s === "completed",
        not_received: (s) => s === "completed"
      };

      if (!rules[action](status)) {
        await ctx.reply(`مينفعش تنفيذ الطلب ده. حالة الطلب الحالية: *${status}*`, {
          parse_mode: "Markdown"
        });
        return;
      }

      // تنفيذ
      const res = await apiAction(orderId, action);
      if (!res?.ok) {
        await ctx.reply("حصلت مشكلة أثناء التنفيذ. حاول لاحقًا.");
        return;
      }

      cooldown.set(key, now());
      ctx.session.action = null;

      await ctx.reply(`تم ✅\n${res.message}\n(طلب: ${orderId})`, mainMenu());
      return;
    }

    await ctx.reply("اختار عملية من الأزرار، أو ابعت رقم طلب بعد ما تختار العملية.", mainMenu());
    return;
  }

  // ====== لو مش متفعّل ======
  const pending = pendingActivation.get(tgId);

  // لو منتظر كود
  if (pending) {
    if (now() > pending.expiresAt) {
      pendingActivation.delete(tgId);
      await ctx.reply("الكود انتهت صلاحيته. ابعت username تاني عشان نطلع كود جديد.");
      return;
    }

    if (/^\d{6}$/.test(text)) {
      pending.tries += 1;
      if (pending.tries > 5) {
        pendingActivation.delete(tgId);
        await ctx.reply("محاولات كتير. ابعت username تاني بعد شوية.");
        return;
      }

      if (text !== pending.code) {
        await ctx.reply("الكود غلط. جرّب تاني.");
        return;
      }

      // تفعيل
      const user = await apiFindUserByUsername(pending.username);
      links.set(tgId, { username: pending.username, verified: true, userId: user.userId });

      pendingActivation.delete(tgId);
      await ctx.reply("تم تفعيل البوت على حسابك ✅\nاختار العملية من الأزرار 👇", mainMenu());
      return;
    }

    await ctx.reply("ابعت كود التفعيل (6 أرقام).");
    return;
  }

  // أول رسالة: username
  const username = text.replace("@", "");
  const user = await apiFindUserByUsername(username);

  if (!user) {
    await ctx.reply("مش لاقي الحساب ده في الموقع. اتأكد من الـ username وابعته تاني.");
    return;
  }

  const code = genCode();
  pendingActivation.set(tgId, {
    username,
    code,
    expiresAt: now() + 10 * 60 * 1000,
    tries: 0
  });

  await apiSendActivationToSiteTickets(user.userId, code);

  await ctx.reply(
    "تمام. بعتّلك *كود تفعيل* داخل تذاكر الموقع.\nابعت هنا الكود (6 أرقام) عشان نكمّل.",
    { parse_mode: "Markdown" }
  );
});

bot.launch();
console.log("Bot is running...");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
