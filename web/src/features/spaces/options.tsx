import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Icon } from "../../components/index.ts";
import { stabilizeMenuPointer } from "../../shared/menu-pointer.ts";

export function SpaceOptions(props: {
  disabled: boolean; wallAvailable: boolean; fit(): void; copy(): void; wall(): void;
}) {
  return <DropdownMenu modal={false} placement="bottom-end" gutter={4} fitViewport overflowPadding={8}>
    <DropdownMenu.Trigger class="space-icon" aria-label="Space options" title="Space options" disabled={props.disabled}><Icon name="ellipsis" /></DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content class="context-menu" aria-label="Space options" ref={stabilizeMenuPointer}>
      <DropdownMenu.Item class="context-item" onSelect={props.fit}><Icon name="fit" />Fit canvas</DropdownMenu.Item>
      <DropdownMenu.Item class="context-item" onSelect={props.copy}><Icon name="copy" />Copy space link</DropdownMenu.Item>
      <DropdownMenu.Separator class="context-separator" />
      <DropdownMenu.Item class="context-item" disabled={!props.wallAvailable} onSelect={props.wall}><Icon name="grid" />Session wall</DropdownMenu.Item>
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu>;
}
