import { imageView, type ImageDrafts } from "./images.ts";
import "./images.css";

export function ImagePicker(props: { actions: () => ImageDrafts }) {
  let picker!: HTMLInputElement;
  return <>
    <input ref={picker} type="file" class="visually-hidden" tabIndex={-1} aria-label="Choose images" accept="image/png,image/jpeg,image/webp" multiple
      onChange={() => { props.actions().picked(picker.files); picker.value = ""; }} />
    <button type="button" class="button icon-button image-add" aria-label="Add images" title={imageView.hint} disabled={!imageView.enabled}
      onClick={() => { props.actions().capturePicker(); picker.click(); }}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  </>;
}
