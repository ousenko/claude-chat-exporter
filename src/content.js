(() => {
if (globalThis.chatExporterLoaded) {
  return;
}

globalThis.chatExporterLoaded = true;

const selectors = {
  claudeTitle:
    '[data-testid="chat-title-button"] .truncate, button[data-testid="chat-title-button"] div.truncate',
  claudeMessages:
    '[data-testid^="user-message"], [data-testid^="assistant-message"], [data-is-streaming]',
  chatGptMessages: '[data-testid^="conversation-turn-"]'
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "export-markdown") {
    return false;
  }

  exportCurrentConversation(message.artifacts || [])
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || "Export failed." });
    });

  return true;
});

async function exportCurrentConversation(artifacts) {
  const artifactFiles = normalizeArtifactFiles(artifacts);
  const conversation = (await fetchConversation()) || await extractVisibleConversationFromDom();

  if (!conversation.messages.length) {
    throw new Error("No messages found on this chat page.");
  }

  const baseName = slugify(conversation.title || "chat_conversation");
  const downloadedFiles = await downloadConversationFiles(conversation.files || []);
  const files = [
    {
      name: "chat.md",
      content: buildMarkdown(conversation)
    },
    ...downloadedFiles.files,
    ...downloadedFiles.errors,
    ...(conversation.artifacts || []),
    ...artifactFiles.map((artifact, index) => ({
      name: `deepresearch-${String(index + 1).padStart(2, "0")}-${slugify(artifact.title || "artifact")}.md`,
      content: buildArtifactMarkdown(artifact)
    }))
  ];

  const filename = `${baseName}.zip`;
  downloadBlob(createZip(files), filename);

  return {
    ok: true,
    filename
  };
}

async function fetchConversation() {
  if (isClaude()) return fetchClaudeConversation();
  if (isChatGpt()) return fetchChatGptConversation();
  return null;
}

async function fetchClaudeConversation() {
  const conversationId = getClaudeConversationId();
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
  const messages = normalizeClaudeMessages(data.chat_messages || data.messages || []);

  if (!messages.length) {
    return null;
  }

  return {
    title: data.name || getTitleFromDom() || "claude_conversation",
    messages
  };
}

async function fetchChatGptConversation() {
  const conversationId = getChatGptConversationId();
  if (!conversationId) return null;

  const token = getChatGptAccessToken();
  if (!token) return null;

  const response = await fetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
    credentials: "include",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`
    }
  });

  if (!response.ok) {
    return null;
  }

  const data = await response.json();
  const files = collectChatGptFiles(data);
  const fileIndex = buildFileIndex(files);
  const messages = normalizeChatGptMessages(data, fileIndex);

  if (!messages.length) {
    return null;
  }

  return {
    title: data.title || getTitleFromDom() || "chatgpt_conversation",
    messages,
    files
  };
}

function getClaudeConversationId() {
  const segments = window.location.pathname.split("/").filter(Boolean);
  const chatIndex = segments.indexOf("chat");

  if (chatIndex >= 0 && segments[chatIndex + 1]) {
    return segments[chatIndex + 1];
  }

  const lastSegment = segments.at(-1);
  return looksLikeId(lastSegment) ? lastSegment : null;
}

function getChatGptConversationId() {
  const segments = window.location.pathname.split("/").filter(Boolean);
  const chatIndex = segments.indexOf("c");
  return chatIndex >= 0 ? segments[chatIndex + 1] : null;
}

function looksLikeId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{8,}$/.test(value);
}

function getCookieValue(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const value = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`))?.[1];
  return value ? decodeURIComponent(value) : null;
}

function getChatGptAccessToken() {
  try {
    const bootstrap = document.getElementById("client-bootstrap")?.textContent || "{}";
    return JSON.parse(bootstrap).session?.accessToken || null;
  } catch {
    return null;
  }
}

function normalizeClaudeMessages(rawMessages) {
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

function normalizeChatGptMessages(data, fileIndex) {
  const mapping = data.mapping || {};

  return getChatGptMessageOrder(mapping, data.current_node)
    .map((id) => mapping[id]?.message)
    .filter(Boolean)
    .filter(isVisibleChatGptMessage)
    .map((message) => {
      const role = normalizeRole(message.author?.role);
      const content = normalizeChatGptContent(message, fileIndex);

      if (!role || !content.trim()) {
        return null;
      }

      return {
        role,
        createdAt: message.create_time ? new Date(message.create_time * 1000).toISOString() : null,
        content: content.trim()
      };
    })
    .filter(Boolean);
}

function collectChatGptFiles(data) {
  const mapping = data.mapping || {};
  const files = [];
  const seen = new Map();

  for (const id of getChatGptMessageOrder(mapping, data.current_node)) {
    const message = mapping[id]?.message;
    if (!message) continue;

    if (message.author?.role === "user") {
      for (const attachment of message.metadata?.attachments || []) {
        addChatGptFile(files, seen, attachment);
      }
    }

    if (isVisibleChatGptMessage(message)) {
      for (const reference of message.metadata?.content_references || []) {
        if (reference.type === "file") {
          addChatGptFile(files, seen, reference);
        }
      }
    }
  }

  return files;
}

function addChatGptFile(files, seen, source) {
  const id = getChatGptFileId(source);
  const name = getChatGptFileName(source, id);

  if (!id && !name) return null;

  const key = id || `name:${name}`;
  if (seen.has(key)) return seen.get(key);

  const file = {
    id,
    name,
    mimeType: source.mime_type || source.mimeType || "",
    size: source.size || source.size_bytes || 0,
    path: uniqueFilePath(files, name, source.mime_type || source.mimeType || "")
  };

  files.push(file);
  seen.set(key, file);
  return file;
}

function getChatGptFileId(source) {
  return source.id || source.file_id || source.fileId || source.library_file_id || "";
}

function getChatGptFileName(source, fallback) {
  return source.name || source.file_name || source.filename || source.title || source.alt || fallback || "";
}

function buildFileIndex(files) {
  const index = new Map();

  for (const file of files) {
    for (const key of [file.id, file.name]) {
      if (key) index.set(key, file);
    }
  }

  return index;
}

function isVisibleChatGptMessage(message) {
  if (message.metadata?.is_visually_hidden_from_conversation) return false;
  if (!["user", "assistant"].includes(message.author?.role)) return false;
  if (!["text", "multimodal_text"].includes(message.content?.content_type)) return false;
  if (message.recipient && message.recipient !== "all") return false;
  return true;
}

function getChatGptMessageOrder(mapping, currentNode) {
  if (currentNode && mapping[currentNode]) {
    const ids = [];
    let id = currentNode;

    while (id && mapping[id]) {
      ids.push(id);
      id = mapping[id].parent;
    }

    return ids.reverse();
  }

  return Object.entries(mapping)
    .sort(([, a], [, b]) => (a.message?.create_time || 0) - (b.message?.create_time || 0))
    .map(([id]) => id);
}

function normalizeChatGptContent(message, fileIndex) {
  const content = normalizeContent(message.content?.parts || message.content);
  const linkedCitations = linkChatGptFileCitations(content, message.metadata?.content_references, fileIndex);
  const linkedContent = linkChatGptLocalFileLinks(linkedCitations, fileIndex);
  const attachments = normalizeAttachments(message.metadata?.attachments, fileIndex);
  const references = normalizeContentReferences(message.metadata?.content_references, fileIndex);
  return [linkedContent, attachments, references].filter(Boolean).join("\n\n");
}

function normalizeAttachments(attachments, fileIndex) {
  if (!Array.isArray(attachments) || !attachments.length) return "";

  const lines = attachments
    .map((attachment) => {
      const name = getChatGptFileName(attachment, "attachment");
      const mime = attachment.mime_type || attachment.mimeType || "";
      const file = findIndexedFile(fileIndex, attachment);
      const link = file ? markdownLink(name, file.path) : name;
      return [link, mime].filter(Boolean).join(" - ");
    })
    .filter(Boolean);

  return lines.length ? ["Attachments:", ...lines].join("\n") : "";
}

function normalizeContentReferences(references, fileIndex) {
  if (!Array.isArray(references) || !references.length) return "";

  const lines = references
    .map((reference) => {
      if (reference.type === "file") {
        const file = findIndexedFile(fileIndex, reference);
        const matchedText = reference.matched_text || "";
        if (file && matchedText) return "";

        const name = getChatGptFileName(reference, "file");
        return file ? markdownLink(name, file.path) : name;
      }

      const title = reference.title || reference.name || reference.alt || "";
      const url = reference.url || reference.link || "";
      return [title, url].filter(Boolean).join(" - ");
    })
    .filter(Boolean);

  return lines.length ? ["References:", ...lines].join("\n") : "";
}

function linkChatGptFileCitations(content, references, fileIndex) {
  if (!content || !Array.isArray(references)) return content;

  let linked = content;
  for (const reference of references) {
    if (reference.type !== "file" || !reference.matched_text) continue;

    const file = findIndexedFile(fileIndex, reference);
    if (!file) continue;

    const label = getChatGptFileName(reference, file.name);
    linked = linked.split(reference.matched_text).join(markdownLink(label, file.path));
  }

  return linked;
}

function linkChatGptLocalFileLinks(content, fileIndex) {
  if (!content || !fileIndex) return content;

  return content.replace(/\[([^\]]+)]\((sandbox:[^)]+|attachment:[^)]+)\)/g, (match, label, url) => {
    const file = findIndexedFileByLocalUrl(fileIndex, label, url);
    return file ? markdownLink(label || file.name, file.path) : match;
  });
}

function findIndexedFileByLocalUrl(fileIndex, label, url) {
  const pathName = decodeUriSafe(url.split("?")[0]).split(/[\\/]/).filter(Boolean).at(-1) || "";

  for (const key of [url, pathName, label]) {
    if (key && fileIndex.has(key)) return fileIndex.get(key);
  }

  return null;
}

function decodeUriSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function findIndexedFile(fileIndex, source) {
  if (!fileIndex) return null;

  for (const key of [getChatGptFileId(source), getChatGptFileName(source, "")]) {
    if (key && fileIndex.has(key)) return fileIndex.get(key);
  }

  return null;
}

function normalizeRole(role) {
  if (role === "human" || role === "user") return "Human";
  if (role === "assistant" || role === "claude") return isChatGpt() ? "ChatGPT" : "Claude";
  if (role === "tool") return "Tool";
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

  if (typeof block.summary === "string") {
    return block.summary;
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

async function extractVisibleConversationFromDom() {
  if (isChatGpt()) {
    return collectChatGptDomConversation();
  }

  const blocks = Array.from(document.querySelectorAll(selectors.claudeMessages));

  if (!blocks.length && isArtifactPage()) {
    return {
      title: getTitleFromDom() || document.title || "artifact",
      messages: [{
        role: "Artifact",
        createdAt: null,
        content: document.body?.innerText?.trim() || ""
      }].filter((message) => message.content)
    };
  }

  const messages = blocks
    .map((element) => {
      const content = getReadableText(element);
      if (!content) return null;

      return {
        role: inferRoleFromElement(element),
        createdAt: null,
        content
      };
    })
    .filter(Boolean);

  return {
    title: getTitleFromDom() || document.title || "chat_conversation",
    messages,
    artifacts: []
  };
}

async function collectChatGptDomConversation() {
  const scrollRoot = document.scrollingElement || document.documentElement;
  const originalTop = scrollRoot.scrollTop;
  const messages = new Map();
  const artifacts = new Map();
  let staleSteps = 0;

  scrollRoot.scrollTop = 0;
  await delay(120);

  for (let step = 0; step < 180; step++) {
    const beforeSize = messages.size + artifacts.size;
    collectRenderedChatGpt(messages, artifacts);

    const atBottom = scrollRoot.scrollTop + window.innerHeight >= scrollRoot.scrollHeight - 4;
    if (atBottom) {
      break;
    }

    scrollRoot.scrollTop += Math.max(400, Math.floor(window.innerHeight * 0.8));
    await delay(90);

    staleSteps = messages.size + artifacts.size === beforeSize ? staleSteps + 1 : 0;
    if (staleSteps > 20) {
      break;
    }
  }

  collectRenderedChatGpt(messages, artifacts);
  scrollRoot.scrollTop = originalTop;

  return {
    title: getTitleFromDom() || document.title || "chatgpt_conversation",
    messages: Array.from(messages.values()).sort((a, b) => a.index - b.index),
    artifacts: Array.from(artifacts.values())
  };
}

function collectRenderedChatGpt(messages, artifacts) {
  for (const element of document.querySelectorAll(selectors.chatGptMessages)) {
    const content = getReadableText(element);
    const id = element.getAttribute("data-turn-id") || element.getAttribute("data-testid");
    if (id && content && !messages.has(id)) {
      messages.set(id, {
        index: getTurnIndex(element),
        role: inferRoleFromElement(element),
        createdAt: null,
        content
      });
    }

    for (const artifact of getTurnArtifactFiles(element)) {
      if (!artifacts.has(artifact.name)) {
        artifacts.set(artifact.name, artifact);
      }
    }
  }
}

function getTurnArtifactFiles(element) {
  return Array.from(element.querySelectorAll("button, a"))
    .map((node) => (node.innerText || node.getAttribute("aria-label") || "").trim())
    .filter((text) => /\.md\b|deep research|research report|report\.md/i.test(text))
    .map((name) => ({
      name: `${slugify(name.replace(/\.md\b/i, ""))}.md`,
      content: getReadableText(element)
    }))
    .filter((file) => file.content);
}

function inferRoleFromElement(element) {
  const turn = element.getAttribute("data-turn");
  if (turn === "user") return "Human";
  if (turn === "assistant") return isChatGpt() ? "ChatGPT" : "Claude";

  const testId = element.getAttribute("data-testid") || "";
  if (testId.includes("user")) return "Human";
  if (testId.includes("assistant")) return "Claude";

  const role = element.querySelector("[data-message-author-role]")?.getAttribute("data-message-author-role");
  return normalizeRole(role) || "Message";
}

function buildMarkdown(conversation) {
  const lines = [`# ${conversation.title || "Conversation"}`, ""];

  for (const message of conversation.messages) {
    const timestamp = message.createdAt ? ` (${formatDateTime(message.createdAt)})` : "";
    lines.push(`## ${message.role}${timestamp}`, "", message.content, "", "---", "");
  }

  return lines.join("\n");
}

function buildArtifactMarkdown(artifact) {
  return [`# ${artifact.title || "Artifact"}`, artifact.url || "", "", artifact.content].filter(Boolean).join("\n");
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
  if (isChatGpt()) {
    return document.title && document.title !== "ChatGPT" ? document.title : null;
  }

  const titleElement = document.querySelector(selectors.claudeTitle);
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

  return slug || "chat_conversation";
}

function uniqueFilePath(files, name, mimeType) {
  const used = new Set(files.map((file) => file.path));
  const safeName = sanitizeFileName(name, mimeType);
  const numberedName = `${String(files.length + 1).padStart(3, "0")}-${safeName}`;
  let path = `files/${numberedName}`;
  let copy = 2;

  while (used.has(path)) {
    path = `files/${numberedName.replace(/(\.[^.]+)?$/, `-${copy}$1`)}`;
    copy += 1;
  }

  return path;
}

function sanitizeFileName(name, mimeType) {
  const lastSegment = String(name || "file").split(/[\\/]/).filter(Boolean).at(-1) || "file";
  const extension = getFileExtension(lastSegment) || extensionForMimeType(mimeType);
  const base = extension ? lastSegment.slice(0, -extension.length) : lastSegment;
  const safeBase = base
    .replace(/[<>:"/\\|?*\u0000-\u001F()[\]{}#%]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[_ .]+|[_ .]+$/g, "")
    .slice(0, 120) || "file";

  return `${safeBase}${extension}`;
}

function getFileExtension(name) {
  const match = String(name).match(/\.[A-Za-z0-9]{1,10}$/);
  return match ? match[0].toLowerCase() : "";
}

function extensionForMimeType(mimeType) {
  const extensions = {
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "text/plain": ".txt",
    "text/markdown": ".md"
  };

  return extensions[mimeType] || "";
}

function markdownLink(label, path) {
  const safeLabel = String(label || path).replace(/]/g, "\\]");
  return `[${safeLabel}](${encodeURI(path)})`;
}

function getReadableText(element) {
  const clone = element.cloneNode(true);
  clone.querySelectorAll("button, svg, [aria-hidden='true']").forEach((node) => node.remove());
  return (clone.innerText || "")
    .replace(/^ChatGPT said:\s*/i, "")
    .replace(/^You said:\s*/i, "")
    .trim();
}

function getTurnIndex(element) {
  const match = element.getAttribute("data-testid")?.match(/conversation-turn-(\d+)/);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function normalizeArtifactFiles(artifacts) {
  const seen = new Set();

  return artifacts
    .map((artifact) => ({
      title: artifact.title || "Deep Research",
      url: artifact.url || "",
      content: artifact.text || artifact.content || ""
    }))
    .filter((artifact) => artifact.content.trim())
    .filter((artifact) => {
      const key = `${artifact.url}\n${artifact.content.slice(0, 500)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

async function downloadConversationFiles(files) {
  const downloaded = [];
  const errors = [];

  for (const file of files) {
    try {
      const data = await downloadConversationFile(file);
      downloaded.push({
        name: file.path,
        data
      });
    } catch (error) {
      errors.push(`- ${file.name}: ${error?.message || "download failed"}`);
    }
  }

  return {
    files: downloaded,
    errors: errors.length
      ? [{
          name: "files/_download_errors.md",
          content: ["# Download errors", "", ...errors, ""].join("\n")
        }]
      : []
  };
}

async function downloadConversationFile(file) {
  if (isChatGpt()) {
    return downloadChatGptFile(file);
  }

  throw new Error("file download is not supported on this site");
}

async function downloadChatGptFile(file) {
  if (!file.id) {
    throw new Error("missing file id");
  }

  const token = getChatGptAccessToken();
  if (!token) {
    throw new Error("missing access token");
  }

  const metadataResponse = await fetch(`/backend-api/files/${encodeURIComponent(file.id)}/download`, {
    credentials: "include",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`
    }
  });

  if (!metadataResponse.ok) {
    throw new Error(`download URL request failed: ${metadataResponse.status}`);
  }

  const metadata = await metadataResponse.json();
  if (!metadata.download_url) {
    throw new Error("missing download URL");
  }

  const fileResponse = await fetch(metadata.download_url, {
    credentials: "include",
    headers: {
      authorization: `Bearer ${token}`
    }
  });

  if (!fileResponse.ok) {
    throw new Error(`file request failed: ${fileResponse.status}`);
  }

  return new Uint8Array(await fileResponse.arrayBuffer());
}

function downloadBlob(blob, filename) {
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

function createZip(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = getZipData(file, encoder);
    const crc = crc32(data);
    const localHeader = zipLocalHeader(name, data, crc);
    const centralHeader = zipCentralHeader(name, data, crc, offset);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = zipEnd(files.length, centralSize, offset);

  return new Blob([...localParts, ...centralParts, end], { type: "application/zip" });
}

function getZipData(file, encoder) {
  if (file.data instanceof Uint8Array) return file.data;
  if (file.data instanceof ArrayBuffer) return new Uint8Array(file.data);
  if (file.content instanceof Uint8Array) return file.content;
  if (file.content instanceof ArrayBuffer) return new Uint8Array(file.content);
  return encoder.encode(file.content || "");
}

function zipLocalHeader(name, data, crc) {
  const header = new Uint8Array(30 + name.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true);
  view.setUint16(8, 0, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, data.length, true);
  view.setUint16(26, name.length, true);
  header.set(name, 30);

  return header;
}

function zipCentralHeader(name, data, crc, offset) {
  const header = new Uint8Array(46 + name.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, 0, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, data.length, true);
  view.setUint32(24, data.length, true);
  view.setUint16(28, name.length, true);
  view.setUint32(42, offset, true);
  header.set(name, 46);

  return header;
}

function zipEnd(fileCount, centralSize, centralOffset) {
  const header = new Uint8Array(22);
  const view = new DataView(header.buffer);

  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, fileCount, true);
  view.setUint16(10, fileCount, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);

  return header;
}

function crc32(bytes) {
  let crc = 0xffffffff;

  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isClaude() {
  return ["claude.ai", "www.claude.ai"].includes(window.location.hostname);
}

function isChatGpt() {
  return ["chatgpt.com", "chat.openai.com"].includes(window.location.hostname);
}

function isArtifactPage() {
  return window.location.hostname.endsWith(".oaiusercontent.com");
}
})();
