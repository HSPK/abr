const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function messageContent(data) {
  const texts = [];
  let attachments = 0;
  function visit(value, depth = 0) {
    if (depth > 4) return;
    if (typeof value === "string") { texts.push(value); return; }
    if (Array.isArray(value)) { for (const block of value) visit(block, depth + 1); return; }
    if (!record(value)) return;
    if (["text", "input_text", "output_text"].includes(value.type)) {
      if (typeof value.text === "string") texts.push(value.text);
      else if (record(value.text) && typeof value.text.value === "string") texts.push(value.text.value);
    } else if (["image", "image_url", "input_image", "file", "audio", "resource"].includes(value.type)) {
      attachments++;
    }
  }
  if (record(data)) visit(data.content);
  if (record(data) && Array.isArray(data.attachments)) attachments = Math.max(attachments, data.attachments.length);
  if (record(data) && Number.isSafeInteger(data.attachmentCount) && data.attachmentCount > 0) {
    attachments = Math.max(attachments, data.attachmentCount);
  }
  return { text: texts.join(""), attachmentCount: attachments };
}

export function messageText(data) {
  const content = messageContent(data);
  if (content.text.trim()) return content.text;
  return content.attachmentCount ? `${content.attachmentCount} attachment${content.attachmentCount === 1 ? "" : "s"}` : "";
}

export function isUserMessage(event) {
  if (event.type !== "user.message" || event.data?.isAutopilotContinuation === true) return false;
  if (typeof event.data?.agentId === "string" && event.data.agentId) return false;
  const source = event.data?.source;
  return typeof source !== "string" || (!source.startsWith("agent-") && !source.startsWith("skill-"));
}
