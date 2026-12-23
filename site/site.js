if (navigator.clipboard?.writeText) {
  for (const code of document.querySelectorAll("pre code")) {
    const button = document.createElement("button");
    const label = code.textContent.includes("\n") ? "Copy installation commands" : `Copy ${code.textContent}`;
    const icon = '<svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="7" y="7" width="11" height="11" rx="2"/><path d="M13 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h1"/></svg>';
    let reset;
    function ready() {
      button.innerHTML = icon;
      button.ariaLabel = label;
      delete button.dataset.copied;
    }
    ready();
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        button.textContent = "✓";
        button.ariaLabel = "Copied";
        button.dataset.copied = "";
        clearTimeout(reset);
        reset = setTimeout(ready, 1800);
      } catch {
        window.getSelection().selectAllChildren(code);
        button.ariaLabel = "Copy blocked. Copy the selected text manually.";
      }
    });
    code.after(button);
  }
}
