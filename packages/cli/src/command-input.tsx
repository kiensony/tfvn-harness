import React, { useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { terminalText } from "./output.js";
import { slashSuggestions } from "./slash-commands.js";

interface InputState {
  input: string;
  selection: number;
  dismissed: boolean;
}

export function CommandInput({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (text: string) => void;
}) {
  const [state, setState] = useState<InputState>({
    input: "",
    selection: 0,
    dismissed: false,
  });
  // Ink can emit several keys before React commits a render.
  const current = useRef(state);
  const update = (next: InputState) => {
    current.current = next;
    setState(next);
  };
  const suggestions = slashSuggestions(state.input);
  const showSuggestions = !state.dismissed && suggestions.length > 0;
  const selected = Math.min(state.selection, suggestions.length - 1);
  const firstVisible = Math.max(0, selected - 5);
  const edit = (value: string) => {
    update({ input: value.slice(0, 50000), selection: 0, dismissed: false });
  };
  useInput((text, key) => {
    const state = current.current;
    const suggestions = slashSuggestions(state.input);
    const selected = Math.min(state.selection, suggestions.length - 1);
    if (key.escape) {
      update({ ...state, dismissed: true, selection: 0 });
      return;
    }
    if (key.ctrl || key.meta) return;
    if (key.upArrow || key.downArrow) {
      if (!state.dismissed && suggestions.length > 0)
        update({
          ...state,
          selection:
            (selected + (key.upArrow ? -1 : 1) + suggestions.length) %
            suggestions.length,
        });
      return;
    }
    if (key.tab) {
      const suggestion = suggestions[selected];
      if (suggestion) edit(suggestion.value);
      return;
    }
    if (key.return) {
      edit("");
      onSubmit(state.input);
    } else if (key.backspace || key.delete) edit(state.input.slice(0, -1));
    else if (
      text &&
      !key.leftArrow &&
      !key.rightArrow &&
      !key.pageUp &&
      !key.pageDown &&
      !key.home &&
      !key.end
    )
      edit(state.input + text);
  });
  return (
    <Box marginTop={1} flexDirection="column">
      <Box>
        <Text color="cyan">{busy ? "steer > " : "> "}</Text>
        <Text>{terminalText(state.input)}</Text>
      </Box>
      {showSuggestions && (
        <Box flexDirection="column" paddingLeft={2}>
          {suggestions
            .slice(firstVisible, firstVisible + 6)
            .map((suggestion, i) => {
              const active = firstVisible + i === selected;
              return (
                <Text
                  key={suggestion.label}
                  color={active ? "cyan" : undefined}
                  bold={active}
                >
                  {active ? "❯ " : "  "}
                  {suggestion.label}
                  <Text dimColor> · {suggestion.description}</Text>
                </Text>
              );
            })}
          <Text dimColor>
            ↑/↓ choose · Tab complete · Esc dismiss · Enter submit
            {suggestions.length > 6
              ? ` · ${selected + 1}/${suggestions.length}`
              : ""}
          </Text>
        </Box>
      )}
    </Box>
  );
}
