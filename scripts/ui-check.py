"""Browser smoke test for v1: workspaces, real model ReAct tools, user switch.

Requires PostgreSQL + engine (4100) + admin (4300) + Vite (5173) + Playwright.
Run: python scripts/ui-check.py  (screenshots -> .local-artifacts/ui/)
This calls the real configured DeepSeek model, so it can take a minute or two.
"""

from __future__ import annotations

import os
import sys
import time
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


def dismiss_toast(page: Page) -> None:
    close = page.locator(".toast-close")
    if close.count() > 0:
        close.first.click()
        page.locator(".toast").wait_for(state="detached")


def wait_for_real_reply(page: Page, before_count: int, timeout: float = 240.0) -> None:
    """Waits for a new completed assistant message, failing fast on run errors."""
    deadline = time.time() + timeout
    last_error = ""
    while time.time() < deadline:
        error = page.locator(".run-error")
        if error.count() > 0 and error.first.is_visible():
            last_error = error.first.inner_text()
            raise AssertionError(f"model run failed: {last_error}")
        completed = page.locator(".message.assistant .assistant-footer").count()
        streaming = page.locator(".assistant-avatar.pulsing").count()
        if completed > before_count and streaming == 0:
            return
        page.wait_for_timeout(500)
    raise TimeoutError(f"assistant reply did not complete within {timeout}s")


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(
            viewport={"width": 1440, "height": 900},
            locale="zh-CN",
            color_scheme="light",
        )
        page = context.new_page()
        page.set_default_timeout(30_000)
        page.on(
            "console",
            lambda message: console_errors.append(message.text)
            if message.type == "error"
            else None,
        )
        page.on("pageerror", lambda error: page_errors.append(str(error)))

        print("== 初始界面 / 两个用户 / 模型 ==")
        page.goto(BASE, wait_until="networkidle")
        page.get_by_label("输入消息").wait_for(state="attached", timeout=20_000)
        page.locator(".user-select").wait_for(state="visible")
        assert page.locator(".user-select").input_value() == "usr_alice"
        options = page.locator(".user-select option").all_inner_texts()
        assert any("Alice" in item for item in options) and any("Bob" in item for item in options), options
        model_select = page.get_by_label("选择模型")
        assert model_select.locator("option").count() >= 1
        assert "DeepSeek-V4.1-Flash" in model_select.locator("option").all_inner_texts()[0]
        assert page.get_by_label("选择工作区").is_visible()
        shot(page, "01-initial.png")
        ok("Alice default user, Alice/Bob switcher and model selector visible")

        print("== 新建工作区 ==")
        stamp = int(time.time()) % 100000
        workspace_name = f"UI 演示工作区 {stamp}"
        page.locator('.workspace-head-actions button[aria-label="新建工作区"]').click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.locator(".field input").nth(0).fill(workspace_name)
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        page.locator(".workspace-name").filter(has_text=workspace_name).wait_for(state="visible")
        assert "从一句话开始。" in page.locator(".empty-title").inner_text()
        page.get_by_text("工作区已创建").wait_for(state="visible")

        boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_alice'}}).then(r => r.json())"
        )
        workspace = next(w for w in boot["workspaces"] if w["name"] == workspace_name)
        workspace_path = Path(workspace["path"])
        assert workspace_path.is_dir(), workspace_path
        alice_model = boot["models"][0]
        assert page.get_by_label("选择工作区").input_value() == workspace["id"]
        assert page.get_by_label("选择模型").input_value() == alice_model["id"]
        model_label = page.get_by_label("选择模型").locator("option:checked").inner_text()
        assert "DeepSeek-V4.1-Flash" in model_label
        assert page.locator(".header-inner").get_by_text(workspace_name).is_visible()
        dismiss_toast(page)
        shot(page, "02-workspace-ready.png")
        ok("workspace created with local directory; composer selects new workspace + DeepSeek-V4.1-Flash")

        print("== 真实模型 + ReAct 工具调用（write_file → read_file）==")
        prompt = (
            "请严格按顺序使用工具：先调用 write_file 在当前工作区创建 hello.txt，"
            "content 写 Hello from web-agent；等工具返回后，再调用 read_file 读取 hello.txt 确认内容。"
            "最后用一句中文告诉我结果。"
        )
        before = page.locator(".message.assistant .assistant-footer").count()
        page.get_by_label("输入消息").fill(prompt)
        page.get_by_label("输入消息").press("Enter")
        # Wait for a tool card to appear so we know SSE + tool events are flowing.
        page.locator(".tool-card").first.wait_for(state="visible", timeout=180_000)
        wait_for_real_reply(page, before)
        tool_names = page.locator(".tool-card .tool-name").all_inner_texts()
        assert "write_file" in tool_names and "read_file" in tool_names, tool_names
        statuses = page.locator(".tool-card .tool-status").all_inner_texts()
        assert all("调用完成" in status for status in statuses), statuses
        last_assistant = page.locator(".message.assistant").last
        answer = last_assistant.locator(".assistant-content").inner_text()
        assert "hello" in answer.lower(), answer
        assert "DeepSeek" in last_assistant.locator(".assistant-footer").inner_text()
        assert "tokens" in last_assistant.locator(".assistant-footer").inner_text()
        assert (workspace_path / "hello.txt").read_text(encoding="utf-8").strip() == "Hello from web-agent"
        assert page.locator(".conv-item.active .conv-title").count() == 1
        shot(page, "03-react-tool-call.png")
        ok(f"real DeepSeek ReAct loop wrote + read hello.txt via {', '.join(dict.fromkeys(tool_names))}")

        print("== 第二个工作区 + 输入框选择工作区 ==")
        page.locator('.workspace-head-actions button[aria-label="新建工作区"]').click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.locator(".field input").nth(0).fill(f"第二工作区 {stamp}")
        dialog.locator(".field input").nth(1).fill(f"ui-alt-{stamp}")
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        page.locator(".workspace-name").filter(has_text=f"第二工作区 {stamp}").wait_for(state="visible")
        assert "从一句话开始。" in page.locator(".empty-title").inner_text()
        second_boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_alice'}}).then(r => r.json())"
        )
        second_ws = next(w for w in second_boot["workspaces"] if w["name"] == f"第二工作区 {stamp}")
        assert Path(second_ws["path"]).is_dir()
        assert page.get_by_label("选择工作区").input_value() == second_ws["id"]
        # Use the composer's workspace selector to go back to the first workspace.
        page.get_by_label("选择工作区").select_option(workspace["id"])
        assert page.get_by_label("选择工作区").input_value() == workspace["id"]
        assert page.locator(".workspace-row.selected .workspace-toggle").inner_text().strip() == workspace_name
        dismiss_toast(page)
        shot(page, "04-two-workspaces.png")
        # Open the previous conversation again (scope to this run's workspace,
        # because other test runs may already exist under Alice).
        active_group = page.locator(".workspace-group").filter(
            has=page.locator(".workspace-name", has_text=workspace_name)
        ).first
        active_group.locator(".conv-item").first.click()
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        ok("composer workspace picker switches workspaces; previous conversation reopens")

        print("== 刷新恢复 / 用户切换隔离 ==")
        page.reload(wait_until="networkidle")
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        assert page.get_by_label("选择工作区").input_value() == workspace["id"]
        assert page.locator(".user-select").input_value() == "usr_alice"
        ok("reload restores user, workspace selection and persisted messages")

        page.get_by_label("切换用户").select_option("usr_bob")
        page.wait_for_function(
            "(name) => !Array.from(document.querySelectorAll('.workspace-name')).some((el) => el.textContent?.includes(name))",
            arg=workspace_name,
            timeout=15_000,
        )
        assert page.locator(".user-select").input_value() == "usr_bob"
        bob_boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_bob'}}).then(r => r.json())"
        )
        assert bob_boot["user"]["username"] == "bob"
        assert all(w["id"] != workspace["id"] for w in bob_boot["workspaces"])
        assert all(c["workspaceId"] != workspace["id"] for c in bob_boot["conversations"])
        dismiss_toast(page)
        shot(page, "05-user-bob.png")
        ok("switching to Bob hides Alice's workspaces/conversations (x-user-id isolation)")

        print("== Bob 真实对话（EventSource 必须带上用户）==")
        bob_ws_name = f"Bob 回归 {stamp}"
        page.locator('.workspace-head-actions button[aria-label="新建工作区"]').click()
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.locator(".field input").nth(0).fill(bob_ws_name)
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        page.locator(".workspace-name").filter(has_text=bob_ws_name).wait_for(state="visible")
        assert "从一句话开始。" in page.locator(".empty-title").inner_text()
        bob_before = page.locator(".message.assistant .assistant-footer").count()
        page.get_by_label("输入消息").fill("请只回复：pong。不要调用任何工具。")
        page.get_by_label("输入消息").press("Enter")
        wait_for_real_reply(page, bob_before)
        assert page.locator(".reconnect-hint").count() == 0
        assert page.locator(".send-button.stop").count() == 0
        assert "pong" in page.locator(".message.assistant").last.inner_text().lower()
        shot(page, "06-bob-reply.png")
        ok("Bob can send and stream a reply (EventSource query user auth)")

        page.get_by_label("切换用户").select_option("usr_alice")
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        assert page.locator(".workspace-name").filter(has_text=workspace_name).count() == 1
        ok("switching back to Alice restores her conversation")

        print("== 移动端布局 ==")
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
        mpage.get_by_label("输入消息").wait_for(state="attached")
        mpage.get_by_role("button", name="打开侧栏").click()
        mpage.locator(".sidebar.open").wait_for(state="visible")
        mpage.wait_for_function(
            "() => (document.querySelector('.sidebar')?.getBoundingClientRect().x ?? -999) >= -1",
            timeout=3000,
        )
        shot(mpage, "07-mobile-sidebar.png")
        mpage.locator(".sidebar-scrim").click(position={"x": 370, "y": 420})
        mpage.locator(".sidebar.open").wait_for(state="detached")
        mpage.get_by_label("输入消息").wait_for(state="visible")
        shot(mpage, "08-mobile-chat.png")
        mobile.close()
        ok("mobile shell + workspace sidebar still render")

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
