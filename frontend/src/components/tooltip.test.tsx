import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { expect, it } from "vitest";
import { Tooltip, TooltipButton, TooltipTrigger } from "./tooltip";

it("updates or removes help without replacing the focused control", () => {
  const [text, setText] = createSignal("First help");
  render(() => <Tooltip text={text()}><TooltipTrigger as="select" aria-label="Device"><option>Default</option></TooltipTrigger></Tooltip>);
  const select = screen.getByRole("combobox", { name: "Device" });
  select.focus();
  expect(screen.getByRole("tooltip")).toHaveTextContent("First help");
  setText("Updated help");
  expect(screen.getByRole("tooltip")).toHaveTextContent("Updated help");
  setText("");
  expect(screen.getByRole("combobox", { name: "Device" })).toBe(select);
  expect(document.activeElement).toBe(select);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  expect(select).not.toHaveAccessibleDescription();
  fireEvent.blur(select);
});

it("shows help on a disabled button without enabling its action", () => {
  let actions = 0;
  const [disabled, setDisabled] = createSignal(false);
  render(() => <Tooltip text="At the limit"><TooltipButton disabled={disabled()} onClick={() => actions++}>Raise</TooltipButton></Tooltip>);
  const button = screen.getByRole("button", { name: "Raise" });
  button.focus();
  expect(button).toHaveAccessibleDescription("At the limit");
  fireEvent.blur(button);
  setDisabled(true);
  expect(screen.getByRole("button", { name: "Raise" })).toBe(button);
  fireEvent.pointerEnter(button.parentElement!, { pointerType: "mouse" });
  expect(screen.getByRole("tooltip")).toHaveTextContent("At the limit");
  fireEvent.click(button);
  expect(actions).toBe(0);
  fireEvent.pointerLeave(button.parentElement!, { pointerType: "mouse" });
});
