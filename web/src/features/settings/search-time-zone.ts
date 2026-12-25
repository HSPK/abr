import { createSignal, onCleanup, onMount } from "solid-js";

const key = "abr.search-time-zone.v1";
const defaultZone = "480";
const offsets = [...Array.from({ length: 27 }, (_, i) => (i - 12) * 60),
  -570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825].sort((a, b) => a - b);
export const searchTimeZones = [{ value: "local", label: "Device time zone" }, ...offsets.map(minutes => {
  const hours = Math.floor(Math.abs(minutes) / 60), remainder = Math.abs(minutes) % 60;
  return { value: String(minutes), label: minutes === 0 ? "UTC" : `UTC${minutes < 0 ? "-" : "+"}${hours}${remainder ? `:${remainder}` : ""}` };
})];
const [zone, setZone] = createSignal(defaultZone);
export { zone as searchTimeZone };
const formatter = (timeZone?: string) => new Intl.DateTimeFormat("sv-SE", {
  timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const utc = formatter("UTC"), local = formatter();
export function formatSearchTime(timestamp: string) {
  const value = zone(), date = Date.parse(timestamp);
  return value === "local" ? local.format(date) : utc.format(date + Number(value) * 60000);
}
export function bindSearchTimeZone(setError: (message: string) => void) {
  const restore = (value: string | null) => {
    setError("");
    if (value !== null && !searchTimeZones.some(option => option.value === value)) console.warn("[erga] Invalid saved search time zone.");
    setZone(searchTimeZones.find(option => option.value === value)?.value ?? defaultZone);
  };
  onMount(() => {
    try { restore(localStorage.getItem(key)); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      console.warn("[erga] Browser storage unavailable; using the default search time zone.");
    }
    const sync = (event: StorageEvent) => {
      if ((event.key === key || event.key === null) && event.storageArea === localStorage) restore(event.newValue);
    };
    window.addEventListener("storage", sync);
    onCleanup(() => window.removeEventListener("storage", sync));
  });
  return (value: string | undefined) => {
    if (!searchTimeZones.some(option => option.value === value) || value === undefined) throw new Error("Invalid search time zone");
    setZone(value);
    try { localStorage.setItem(key, value); setError(""); }
    catch (error) {
      if (!(error instanceof DOMException)) throw error;
      setError("Could not save the search time zone. It applies to this tab only.");
    }
  };
}
