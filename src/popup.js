const exportButton = document.querySelector("#export");
const statusElement = document.querySelector("#status");

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isSupportedTab(tab) {
  try {
    const url = new URL(tab.url);
    return [
      "claude.ai",
      "www.claude.ai",
      "chatgpt.com",
      "chat.openai.com"
    ].includes(url.hostname) || url.hostname.endsWith(".oaiusercontent.com");
  } catch {
    return false;
  }
}

exportButton.addEventListener("click", async () => {
  exportButton.disabled = true;
  statusElement.textContent = "Exporting...";

  try {
    const tab = await getActiveTab();

    if (!tab || !isSupportedTab(tab)) {
      statusElement.textContent = "Open a Claude or ChatGPT chat tab first.";
      return;
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["src/content.js"]
    });

    const artifacts = await collectFrameArtifacts(tab.id);
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "export-markdown",
      artifacts
    });

    statusElement.textContent = response?.ok
      ? `Downloaded ${response.filename}`
      : response?.error || "Export failed.";
  } catch (error) {
    statusElement.textContent = error?.message || "Export failed.";
  } finally {
    exportButton.disabled = false;
  }
});

async function collectFrameArtifacts(tabId) {
  const artifacts = new Map();
  let state = null;

  try {
    state = await getScrollState(tabId);
    const maxScroll = Math.max(0, state.scrollHeight - state.clientHeight);
    const steps = maxScroll ? Math.min(80, Math.ceil(maxScroll / Math.max(700, state.clientHeight))) : 0;

    for (let i = 0; i <= steps; i++) {
      const top = steps ? Math.round((maxScroll * i) / steps) : state.scrollTop;
      await scrollChat(tabId, top);
      await sleep(150);

      for (const artifact of await readFrameArtifacts(tabId)) {
        artifacts.set(`${artifact.url}\n${artifact.title}\n${artifact.text}`, artifact);
      }
    }
  } catch {
    return [];
  } finally {
    if (state) {
      try {
        await scrollChat(tabId, state.scrollTop);
      } catch {
      }
    }
  }

  return [...artifacts.values()];
}

async function readFrameArtifacts(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      if (window.top === window) return null;

      const text = document.body?.innerText?.trim() || "";
      if (!text) return null;

      return {
        title: document.title || "",
        url: location.href,
        text
      };
    }
  });

  return frames
    .map((frame) => frame.result)
    .filter(isDeepResearchFrame)
    .map((frame) => ({
      ...frame,
      title: frame.title || "Deep Research",
      text: cleanArtifactText(frame.text)
    }))
    .filter((frame) => frame.text.length > 500);
}

function isDeepResearchFrame(frame) {
  if (!frame) return false;
  return /internal:\/\/deep-research|connector_openai_deep_research/i.test(`${frame.title} ${frame.url}`);
}

function cleanArtifactText(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^\d$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

async function getScrollState(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const scroller = findScroller();
      return {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight
      };

      function findScroller() {
        return [...document.querySelectorAll("main, div")]
          .filter((element) => element.scrollHeight > element.clientHeight + 100)
          .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0] ||
          document.scrollingElement ||
          document.documentElement;
      }
    }
  });

  return result?.result || {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0
  };
}

async function scrollChat(tabId, top) {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [top],
    func: (scrollTop) => {
      const scroller = findScroller();
      scroller.scrollTop = scrollTop;

      function findScroller() {
        return [...document.querySelectorAll("main, div")]
          .filter((element) => element.scrollHeight > element.clientHeight + 100)
          .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0] ||
          document.scrollingElement ||
          document.documentElement;
      }
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
