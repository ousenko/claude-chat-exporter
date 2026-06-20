const exportButton = document.querySelector("#export");
const statusElement = document.querySelector("#status");

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isClaudeTab(tab) {
  try {
    const url = new URL(tab.url);
    return url.hostname === "claude.ai" || url.hostname === "www.claude.ai";
  } catch {
    return false;
  }
}

exportButton.addEventListener("click", async () => {
  exportButton.disabled = true;
  statusElement.textContent = "Exporting...";

  try {
    const tab = await getActiveTab();

    if (!tab || !isClaudeTab(tab)) {
      statusElement.textContent = "Open a Claude chat tab first.";
      return;
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["src/content.js"]
    });

    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "export-markdown"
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
