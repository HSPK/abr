import { chromium } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";

const assets = new URL("../web/assets/", import.meta.url);
const source = await readFile(new URL("erga.svg", assets), "utf8");
const monochrome = source.replace(/\s*<style>[\s\S]*?<\/style>/, "").replace("<path ", '<path stroke="#000" ');
const raster = monochrome.replace('fill="none">', 'fill="none"><rect width="32" height="32" rx="6" fill="#ededed"/>')
  .replace('stroke="#000"', 'stroke="#171717"');
const darkTouchIcon = monochrome.replace('fill="none">', 'fill="none"><rect width="32" height="32" fill="#171717"/>')
  .replace('stroke="#000"', 'stroke="#fff"');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
  const images = [];
  for (const size of [16, 32, 48]) {
    await page.setContent(`<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${raster}`);
    images.push(await page.locator("svg").screenshot({ omitBackground: true }));
  }
  await writeFile(new URL("erga-favicon.png", assets), images[1]);
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, size] of [16, 32, 48].entries()) {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(images[index].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  }
  await writeFile(new URL("favicon.ico", assets), Buffer.concat([header, ...images]));
  await writeFile(new URL("erga-pinned.svg", assets), monochrome);
  for (const size of [180, 192, 512]) {
    await page.setViewportSize({ width: size, height: size });
    const touch = size === 180;
    await page.setContent(`<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${touch ? darkTouchIcon : raster}`);
    await writeFile(new URL(`erga-app-${size}.png`, assets), await page.locator("svg").screenshot({ omitBackground: !touch }));
  }
} finally {
  await browser.close();
}
