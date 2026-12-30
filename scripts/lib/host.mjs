// What the host this engine runs under does with recalled text. Each HydraDB coding-agent plugin
// has its own copy of this file; the rest of the engine is shared.
export const HOST = Object.freeze({
  // The longest text the host passes to the model whole, in `characters` or `bytes`; null when it has
  // no limit. Claude Code replaces a longer one by a file path and a short preview.
  //   hookLimit     the additionalContext of a hook (https://code.claude.com/docs/en/hooks#json-output)
  //   commandLimit  the output of a command (https://code.claude.com/docs/en/tools-reference#output-limits)
  hookLimit: { characters: 10000 },
  commandLimit: { characters: 30000 },
  // The folder beside the transcript where the host keeps the long outputs of a session. The model may
  // read it without asking the user, unlike the plugin's data folder. "" when there is none.
  sessionOutputs: "tool-results"
});
