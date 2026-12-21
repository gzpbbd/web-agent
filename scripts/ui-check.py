"""Browser smoke test for the web UI (Playwright, headless Chromium).

Requires PostgreSQL + engine (4100) + admin (4300) + Vite (5173) running.
Run from the repository root: python scripts/ui-check.py
Screenshots are written to .local-artifacts/ui/.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

BASE = os.environ.get("WEB_URL", "http://127.0.0.1:5173")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui"
OUT.mkdir(parents=True, exist_ok=True)

passed = 0


def ok(name: str) -> None:
    global passed
    passed += 1
    print(f"  PASS {name}")


def shot(page: Page, name: str) -> None:
    page.screenshot(path=str(OUT / name), full_page=False)


def wait_assistant_done(page: Page, timeout: int = 30_000) -> None:
    page.locator(".message.assistant .assistant-footer").last.wait_for(
        state="visible", timeout=timeout
    )


def send(page: Page, text: str) -> None:
    box = page.get_by_label("输入消息")
    box.fill(text)
    box.press("Enter")


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(
            viewport={"width": 1440, "height": 900},
            locale="zh-CN",
            color_scheme="light",
            permissions=["clipboard-read", "clipboard-write"],
        )
        page = context.new_page()
        page.on(
            "console",
            lambda message: console_errors.append(message.text)
            if message.type == "error"
            else None,
        )
        page.on("pageerror", lambda error: page_errors.append(str(error)))

        print("== 空状态 ==")
        page.goto(BASE, wait_until="networkidle")
        page.get_by_label("输入消息").wait_for(state="visible", timeout=20_000)
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        assert page.locator(".brand-name").inner_text() == "web-agent"
        assert page.locator(".workspace-name").inner_text() == "web-agent"
        assert "引擎在线" in page.locator(".user-sub").inner_text()
        assert page.locator(".suggestion").count() == 3
        shot(page, "01-empty.png")
        ok("empty state rendered")

        print("== 普通对话 + 流式回复 ==")
        send(page, "你好")
        wait_assistant_done(page)
        assistant = page.locator(".message.assistant").last
        assert "本地演示模型" in assistant.inner_text()
        assert assistant.locator(".meta-text").first.inner_text() == "本地演示模型"
        assert page.locator(".assistant-avatar.pulsing").count() == 0
        assert page.locator(".conv-item.active .conv-title").inner_text() == "你好"
        assert page.locator(".conv-item").count() == 1
        shot(page, "02-greeting.png")
        ok("streaming greeting, persisted and listed in sidebar")

        print("== 工具调用 ==")
        page.get_by_role("button", name="新会话").click()
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        send(page, "现在几点了？")
        wait_assistant_done(page)
        tool = page.locator(".tool-card").last
        tool.wait_for(state="visible")
        assert tool.locator(".tool-name").inner_text() == "get_current_time"
        assert "调用完成" in tool.locator(".tool-status").inner_text()
        tool.locator("summary").click()
        assert "Asia/Shanghai" in tool.locator(".tool-detail").inner_text()
        assert "现在是" in page.locator(".message.assistant .assistant-content").last.inner_text()
        shot(page, "03-tool.png")

        page.locator(".message.assistant").last.hover()
        page.locator(".message.assistant .copy-button").last.click()
        page.get_by_role("button", name="已复制回复").wait_for(state="visible")
        assert "get_current_time" in page.evaluate("navigator.clipboard.readText()")
        ok("tool call rendered, expandable and reply copied")

        print("== Markdown 代码块 ==")
        page.get_by_role("button", name="新会话").click()
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        send(page, "帮我写一个 TypeScript 防抖函数")
        wait_assistant_done(page)
        code_block = page.locator(".markdown-body .code-block").last
        code_block.wait_for(state="visible")
        assert code_block.locator(".code-lang").inner_text() == "ts"
        assert "export function debounce" in code_block.locator("pre code").inner_text()
        shot(page, "04-code.png")
        code_block.locator(".code-copy").click()
        page.wait_for_function(
            "() => [...document.querySelectorAll('.code-copy')].some((b) => b.textContent === '已复制')",
            timeout=3000,
        )
        assert code_block.locator(".code-copy").inner_text() == "已复制"
        assert "export function debounce" in page.evaluate("navigator.clipboard.readText()")
        ok("markdown code block + code copy button")

        print("== 刷新后恢复 ==")
        page.reload(wait_until="networkidle")
        page.locator(".code-block").last.wait_for(state="visible", timeout=20_000)
        assert "export function debounce" in page.locator(".message.assistant").last.inner_text()
        assert page.locator(".conv-item").count() == 3
        assert "帮我写一个 TypeScript 防抖函数" in page.locator(".conv-item.active").inner_text()
        ok("reload restores selected conversation from PostgreSQL")

        print("== 轨迹 / 统计 ==")
        page.get_by_role("tab", name="轨迹").click()
        page.get_by_text("这段对话是怎么发生的").wait_for(state="visible")
        shot(page, "05-trace.png")
        page.locator(".conv-item", has_text="现在几点了？").click()
        page.get_by_text("从一句话开始。").wait_for(state="detached")
        page.get_by_role("tab", name="轨迹").click()
        trace_tool = page.locator(".trace-tool").last
        trace_tool.wait_for(state="visible")
        assert trace_tool.locator(".trace-tool-name").inner_text() == "get_current_time"
        shot(page, "06-trace-tool.png")
        page.get_by_role("tab", name="统计").click()
        page.get_by_text("这段对话的用量").wait_for(state="visible")
        values = page.locator(".stat-value").all_inner_texts()
        assert values[0] == "1" and values[1] == "1" and values[2] == "1", values
        assert int(values[3].replace(",", "")) > 0
        shot(page, "07-stats.png")
        page.get_by_role("tab", name="对话").click()
        ok("trace and stats tabs")

        print("== 重命名 / 删除 ==")
        page.get_by_role("button", name="重命名对话").click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.get_by_label("对话标题").fill("现在几点")
        dialog.get_by_role("button", name="保存").click()
        dialog.wait_for(state="detached")
        assert page.locator(".chat-header .title").inner_text() == "现在几点"
        assert page.locator(".conv-item.active .conv-title").inner_text() == "现在几点"
        page.get_by_text("对话已重命名").wait_for(state="visible")
        ok("rename dialog updates header and sidebar")

        page.get_by_role("button", name="删除对话").click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        assert "删除这个对话" in dialog.inner_text()
        dialog.get_by_role("button", name="删除对话").click()
        dialog.wait_for(state="detached")
        page.get_by_text("对话已删除").wait_for(state="visible")
        assert page.locator(".conv-item").count() == 2
        assert page.locator(".conv-item", has_text="现在几点").count() == 0
        page.locator(".toast-close").click()
        page.locator(".toast").wait_for(state="detached")
        ok("delete dialog removes conversation")

        print("== 停止生成 ==")
        page.get_by_role("button", name="新会话").click()
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        send(page, "帮我写一个 TypeScript 防抖函数")
        stop_button = page.locator(".send-button.stop")
        stop_button.wait_for(state="visible", timeout=10_000)
        page.locator(".message.assistant .assistant-content").last.wait_for(state="visible")
        stop_button.click()
        page.locator(".interrupted-note").last.wait_for(state="visible", timeout=15_000)
        page.get_by_role("button", name="发送消息").wait_for(state="visible")
        assert page.locator(".send-button.stop").count() == 0
        shot(page, "08-cancelled.png")
        ok("stop button cancels and keeps interrupted partial reply")

        print("== 运行中切换与刷新恢复 ==")
        page.get_by_role("button", name="新会话").click()
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        send(page, "帮我写一个 TypeScript 防抖函数")
        page.locator(".message.assistant .assistant-content").last.wait_for(
            state="visible", timeout=10_000
        )
        page.locator(".conv-item", has_text="你好").first.click()
        page.locator(".message.assistant .assistant-footer").last.wait_for(
            state="visible", timeout=10_000
        )
        page.wait_for_timeout(350)
        page.locator(".conv-item").first.click()
        page.locator(".message.assistant .assistant-footer").last.wait_for(
            state="visible", timeout=20_000
        )
        assert "export function debounce" in page.locator(".message.assistant").last.inner_text()
        ok("switching away and back resumes the in-flight run")

        page.get_by_role("button", name="新会话").click()
        page.get_by_text("从一句话开始。").wait_for(state="visible")
        send(page, "帮我写一个 TypeScript 防抖函数")
        page.locator(".message.assistant .assistant-content").last.wait_for(
            state="visible", timeout=10_000
        )
        page.reload(wait_until="domcontentloaded")
        page.locator(".message.assistant .assistant-footer").last.wait_for(
            state="visible", timeout=20_000
        )
        assert "export function debounce" in page.locator(".message.assistant").last.inner_text()
        ok("reloading mid-run resumes from persisted events")

        print("== 移动端 ==")
        mobile = browser.new_context(
            viewport={"width": 390, "height": 844},
            locale="zh-CN",
            color_scheme="light",
            is_mobile=True,
            has_touch=True,
        )
        mpage = mobile.new_page()
        mpage.on(
            "console",
            lambda message: console_errors.append(message.text)
            if message.type == "error"
            else None,
        )
        mpage.on("pageerror", lambda error: page_errors.append(str(error)))
        mpage.goto(BASE, wait_until="networkidle")
        mpage.get_by_text("从一句话开始。").wait_for(state="visible")
        shot(mpage, "09-mobile-empty.png")
        mpage.get_by_role("button", name="打开侧栏").click()
        mpage.locator(".sidebar.open").wait_for(state="visible")
        mpage.wait_for_function(
            "() => (document.querySelector('.sidebar')?.getBoundingClientRect().x ?? -999) >= -1",
            timeout=3000,
        )
        shot(mpage, "10-mobile-sidebar.png")
        mpage.locator(".sidebar-scrim").click(position={"x": 370, "y": 420})
        mpage.locator(".sidebar.open").wait_for(state="detached")
        send(mpage, "你好")
        mpage.locator(".message.assistant .assistant-footer").last.wait_for(
            state="visible", timeout=20_000
        )
        assert "本地演示模型" in mpage.locator(".message.assistant").last.inner_text()
        shot(mpage, "11-mobile-chat.png")
        mobile.close()
        ok("mobile layout, drawer and chat")

        context.close()
        browser.close()

    if console_errors or page_errors:
        print("\nBrowser errors:")
        for line in console_errors:
            print("  console:", line)
        for line in page_errors:
            print("  pageerror:", line)
        raise AssertionError("browser reported errors")

    print(f"\nUI CHECK PASSED: {passed} checks · screenshots in {OUT}")


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001
        import traceback

        print("\nUI CHECK FAILED")
        traceback.print_exc()
        sys.exit(1)
