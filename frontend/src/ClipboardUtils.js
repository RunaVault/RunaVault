// Requires a secure context (HTTPS or localhost), which is how RunaVault is served.
// Throws if the text could not be copied.
export const copyToClipboard = async (text) => {
  await navigator.clipboard.writeText(text);
};
