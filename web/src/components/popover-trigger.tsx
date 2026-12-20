import { usePopoverContext } from "@kobalte/core/popover";
import type { JSX } from "solid-js";

export function PopoverTrigger(props: Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "ref" | "onClick" | "onPointerDown">) {
  const popover = usePopoverContext();
  // Cancel mouse focus transfer only. Canceling touch pointerdown suppresses clicks on mobile WebKit.
  return <button type="button" {...props} {...popover.dataset()} ref={popover.setTriggerRef}
    aria-haspopup="dialog" aria-expanded={popover.isOpen()} aria-controls={popover.isOpen() ? popover.contentId() : undefined}
    onPointerDown={event => { if (event.pointerType === "mouse") event.preventDefault(); }}
    onClick={popover.toggle} />;
}
