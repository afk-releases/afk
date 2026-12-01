import { describe, expect, it } from "vitest";
import { isPress, pressLine } from "./click-op-press";

/*
 * AFK-10220, criterion 11: each press line is worded by afk's code from the
 * press itself: the tool's verb and the name Playwright's own code gave
 * what it pressed, never the driver's description of the element.
 */
const ran = (code: string) => [{ type: "text", text: `### Ran Playwright code\n\`\`\`js\n${code}\n\`\`\`\n\n### Page\n- Page URL: https://x` }];

describe("a press's line (AFK-10220)", () => {
  it("names what was pressed as the page named it, never the driver's own words", () => {
    expect(pressLine("mcp__playwright__browser_click", { element: "the big green button I think saves", ref: "e7" }, ran("await page.getByRole('button', { name: 'Create GitHub App' }).click();"))).toBe("Pressed Create GitHub App");
    expect(pressLine("mcp__playwright__browser_click", { element: "anything" }, ran("await page.getByText('Developer settings').click();"))).toBe("Pressed Developer settings");
    expect(pressLine("mcp__playwright__browser_click", { element: "anything" }, ran("await page.locator('#x').click();"))).toBe("Pressed an element");
    // A selector the page matched names what it matched.
    expect(pressLine("mcp__playwright__browser_click", { element: "anything" }, ran(`await page.locator('role=checkbox[name="Nightly builds"]').click();`))).toBe("Pressed Nightly builds");
    expect(pressLine("mcp__playwright__browser_click", {}, ran(`await page.locator('internal:label="Password"i').click();`))).toBe("Pressed Password");
    expect(pressLine("mcp__playwright__browser_click", {}, ran("await page.getByRole('link', { name: 'It\\'s here' }).click();"))).toBe("Pressed It's here");
  });

  it("words typing, choosing, keys, opening a page and dialogs from the code that ran", () => {
    expect(pressLine("mcp__playwright__browser_type", { text: "ignored" }, ran("await page.getByRole('textbox', { name: 'GitHub App name' }).fill('afk-fixture-writer');"))).toBe("Typed afk-fixture-writer in GitHub App name");
    expect(pressLine("mcp__playwright__browser_select_option", {}, ran("await page.getByLabel('Contents').selectOption(['Read and write']);"))).toBe("Set Contents to Read and write");
    expect(pressLine("mcp__playwright__browser_press_key", { key: "Enter" }, ran("await page.keyboard.press('Enter');"))).toBe("Pressed the Enter key");
    expect(pressLine("mcp__playwright__browser_navigate", { url: "https://github.com/settings/apps?x=secret" }, ran("await page.goto('https://github.com/settings/apps?x=secret');"))).toBe("Opened github.com/settings/apps");
    expect(pressLine("mcp__playwright__browser_navigate_back", {}, "")).toBe("Went back a page");
    expect(pressLine("mcp__playwright__browser_press_key", {}, "")).toBe("Pressed a key");
    expect(pressLine("mcp__playwright__browser_handle_dialog", { accept: false }, "")).toBe("Dismissed a dialog");
    expect(pressLine("mcp__playwright__browser_fill_form", {}, ran("await page.getByRole('textbox', { name: 'Name' }).fill('a');\nawait page.getByRole('textbox', { name: 'Homepage URL' }).fill('b');"))).toBe("Filled in Name, Homepage URL");
  });

  it("takes no line for a call that only looks, nor for another server's", () => {
    for (const t of ["mcp__playwright__browser_snapshot", "mcp__playwright__browser_take_screenshot", "mcp__playwright__browser_hover", "mcp__harness__await_sign_in", "browser_click"]) {
      expect(isPress(t), t).toBe(false);
      expect(pressLine(t, {}, ""), t).toBeNull();
    }
  });

  it("cuts a long name", () => {
    const line = pressLine("mcp__playwright__browser_click", {}, ran(`await page.getByRole('button', { name: '${"x".repeat(300)}' }).click();`))!;
    expect(line.length).toBe(160);
    expect(line.endsWith("…")).toBe(true);
  });
});
