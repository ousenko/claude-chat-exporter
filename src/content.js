(() => {
if (globalThis.claudeExporterLoaded) {
  return;
}

globalThis.claudeExporterLoaded = true;

const selectors = {
  conversationTitle:
    '[data-testid="chat-title-button"] .truncate, button[data-testid="chat-title-button"] div.truncate',
  messageBlocks:
    '[data-testid^="user-message"], [data-testid^="assistant-message"], [data-is-streaming]'
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "export-markdown") {
    return false;
  }

  exportCurrentConversation()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || "Export failed." });
    });

  return true;
});

async function exportCurrentConversation() {
  const apiConversation = await fetchConversation();
  const conversation = apiConversation || extractVisibleConversationFromDom();

  if (!conversation.messages.length) {
    throw new Error("No messages found on this Claude page.");
  }

  const markdown = buildMarkdown(conversation);
  const filename = `${slugify(conversation.title || "claude_conversation")}.md`;
  downloadText(markdown, filename, "text/markdown;charset=utf-8");

  return {
    ok: true,
    filename
  };
}

async function fetchConversation() {
  const conversationId = getConversationIdFromUrl();
  const orgId = getCookieValue("lastActiveOrg");

  if (!conversationId || !orgId) {
    return null;
  }

  const endpoint =
    `/api/organizations/${encodeURIComponent(orgId)}` +
    `/chat_conversations/${encodeURIComponent(conversationId)}` +
    "?tree=true&rendering_mode=messages&render_all_tools=true";

  const response = await fetch(endpoint, {
    credentials: "include",
    headers: {
      accept: "application/json"
    }
  });

  if (!response.ok) {
    return null;
  }

  const data = await response.json();
  const messages = normalizeApiMessages(data.chat_messages || data.messages || []);

  if (!messages.length) {
    return null;
  }

  return {
    title: data.name || getTitleFromDom() || "claude_conversation",
    messages
  };
}

function getConversationIdFromUrl() {
  const segments = window.location.pathname.split("/").filter(Boolean);
  const chatIndex = segments.indexOf("chat");

  if (chatIndex >= 0 && segments[chatIndex + 1]) {
    return segments[chatIndex + 1];
  }

  const lastSegment = segments.at(-1);
  return looksLikeId(lastSegment) ? lastSegment : null;
}

function looksLikeId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{8,}$/.test(value);
}

function getCookieValue(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const value = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`))?.[1];
  return value ? decodeURIComponent(value) : null;
}

function normalizeApiMessages(rawMessages) {
  return rawMessages
    .map((message) => {
      const role = normalizeRole(message.sender || message.role || message.author);
      const content = normalizeContent(message.content);

      if (!role || !content.trim()) {
        return null;
      }

      return {
        role,
        createdAt: message.created_at || message.createdAt || null,
        content: content.trim()
      };
    })
    .filter(Boolean);
}

function normalizeRole(role) {
  if (role === "human" || role === "user") return "Human";
  if (role === "assistant" || role === "claude") return "Claude";
  return role ? "Message" : null;
}

function normalizeContent(content) {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map(normalizeContentBlock).filter(Boolean).join("\n\n");
  }

  if (content && typeof content === "object") {
    return normalizeContentBlock(content);
  }

  return "";
}

function normalizeContentBlock(block) {
  if (!block) return "";

  if (typeof block === "string") {
    return block;
  }

  if (typeof block.text === "string") {
    return block.text;
  }

  if (typeof block.content === "string") {
    return block.content;
  }

  if (block.type === "tool_use") {
    const name = block.name || "tool";
    const input = block.input ? `\n\n${jsonFence(block.input)}` : "";
    return `[Tool use: ${name}]${input}`;
  }

  if (block.type === "tool_result") {
    return `[Tool result]\n\n${normalizeContent(block.content)}`;
  }

  if (block.file_name || block.filename || block.name) {
    return `[Attachment: ${block.file_name || block.filename || block.name}]`;
  }

  return "";
}

function extractVisibleConversationFromDom() {
  const blocks = Array.from(document.querySelectorAll(selectors.messageBlocks));
  const messages = blocks
    .map((element) => {
      const content = element.innerText?.trim() || "";
      if (!content) return null;

      return {
        role: inferRoleFromElement(element),
        createdAt: null,
        content
      };
    })
    .filter(Boolean);

  return {
    title: getTitleFromDom() || document.title || "claude_conversation",
    messages
  };
}

function inferRoleFromElement(element) {
  const testId = element.getAttribute("data-testid") || "";
  if (testId.includes("user")) return "Human";
  if (testId.includes("assistant")) return "Claude";
  return "Message";
}

function buildMarkdown(conversation) {
  const lines = [`# ${conversation.title || "Conversation with Claude"}`, ""];

  for (const message of conversation.messages) {
    const timestamp = message.createdAt ? ` (${formatDateTime(message.createdAt)})` : "";
    lines.push(`## ${message.role}${timestamp}`, "", message.content, "", "---", "");
  }

  return lines.join("\n");
}

function formatDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function getTitleFromDom() {
  const titleElement = document.querySelector(selectors.conversationTitle);
  const title = titleElement?.textContent?.trim();

  if (!title || title === "Claude" || title.includes("New conversation")) {
    return null;
  }

  return title;
}

function slugify(value) {
  const slug = value
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 100);

  return slug || "claude_conversation";
}

function downloadText(content, filename, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function jsonFence(value) {
  return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}
})();
