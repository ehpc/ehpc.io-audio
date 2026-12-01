import * as TooltipPrimitive from "@kobalte/core/tooltip";
import { createEffect, createSignal, type ComponentProps, type ParentProps } from "solid-js";
import { Button } from "~/components/button";

export const Tooltip = (props: ParentProps<{ text: string; disabled?: boolean }>) => {
  const [open, setOpen] = createSignal(false);
  const disabled = () => props.disabled || !props.text;
  createEffect(() => { if (disabled()) setOpen(false); });
  return <TooltipPrimitive.Root open={open()} onOpenChange={setOpen} openDelay={0} closeDelay={0} disabled={disabled()}>
    {props.children}
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content class="control-tooltip" hidden={!open()}>{props.text}</TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  </TooltipPrimitive.Root>;
};

export const TooltipTrigger = TooltipPrimitive.Trigger;

// The wrapper remains in place as the native button becomes disabled, so
// pointer help still works without changing the button's identity or semantics.
export const TooltipButton = (props: ComponentProps<typeof Button>) => {
  const context = TooltipPrimitive.useTooltipContext();
  return <TooltipTrigger as="span" class="inline-flex" onFocusIn={() => context.openTooltip(true)} onFocusOut={() => context.hideTooltip(true)}>
    <Button {...props} aria-describedby={context.isOpen() ? context.contentId() : undefined} />
  </TooltipTrigger>;
};
