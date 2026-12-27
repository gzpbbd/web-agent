"""Browser smoke test for the pure-input home + workspace/model pickers.

Requires PostgreSQL + engine (4100) + admin (4300) + Vite (5173) + Playwright.
Run: python scripts/ui-check.py  (screenshots -> .local-artifacts/ui/)
This calls the real configured DeepSeek model, so it can take a minute or two.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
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


def choose(page: Page, label: str, option_text: str) -> None:
    """Picks an option from an AppSelect (custom dropdown, not a native <select>)."""
    page.get_by_label(label).click()
    page.locator(".app-select-menu").wait_for(state="visible")
    page.locator(".app-select-menu .app-select-option", has_text=option_text).first.click()
    page.locator(".app-select-menu").wait_for(state="detached")


def selected_value(page: Page, label: str) -> str:
    return page.get_by_label(label).get_attribute("data-value") or ""


def wait_for_real_reply(page: Page, before_count: int, timeout: float = 240.0) -> None:
    """Waits for a new completed assistant message, failing fast on run errors."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        error = page.locator(".run-error")
        if error.count() > 0 and error.first.is_visible():
            raise AssertionError(f"model run failed: {error.first.inner_text()}")
        completed = page.locator(".message.assistant .assistant-footer").count()
        streaming = page.locator(".assistant-avatar.pulsing").count()
        if completed > before_count and streaming == 0:
            return
        page.wait_for_timeout(500)
    raise TimeoutError(f"assistant reply did not complete within {timeout}s")


def create_workspace_from_composer(page: Page, path_text: str) -> None:
    """Uses only the input-box workspace picker (no sidebar shortcut)."""
    choose(page, "选择工作区", "新建工作区")
    dialog = page.get_by_role("dialog")
    dialog.wait_for(state="visible")
    assert dialog.locator("input").count() == 1, "workspace creation should only ask for a path"
    dialog.locator("input").fill(path_text)
    dialog.get_by_role("button", name="创建工作区").click()
    dialog.wait_for(state="hidden")


def workspace_group(page: Page, name: str):
    return page.locator(".workspace-group").filter(
        has=page.locator(".workspace-name", has_text=name)
    ).first


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []
    stamp = int(time.time()) % 100000
    dir_a = tempfile.mkdtemp(prefix=f"webagent-ui-a-{stamp}-")
    dir_b = tempfile.mkdtemp(prefix=f"webagent-ui-b-{stamp}-")
    dir_c = tempfile.mkdtemp(prefix=f"webagent-ui-bob-{stamp}-")
    name_a = Path(dir_a).name
    name_b = Path(dir_b).name
    name_c = Path(dir_c).name
    renamed_a = f"Alice 项目 {stamp}"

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

        print("== 首页 = 纯输入框新会话页 ==")
        page.goto(BASE, wait_until="networkidle")
        page.get_by_label("输入消息").wait_for(state="attached", timeout=20_000)
        page.locator(".chat-view.is-home").wait_for(state="visible")
        assert page.locator(".chat-scroll").count() == 0
        assert page.locator(".empty-title").count() == 0
        assert page.locator(".suggestion").count() == 0
        assert page.locator(".user-select").input_value() == "usr_alice"
        options = page.locator(".user-select option").all_inner_texts()
        assert any("Alice" in item for item in options) and any("Bob" in item for item in options)
        page.get_by_label("选择模型").click()
        page.locator(".app-select-menu").wait_for(state="visible")
        model_options = page.locator(".app-select-menu .app-select-option-label").all_inner_texts()
        page.keyboard.press("Escape")
        page.locator(".app-select-menu").wait_for(state="detached")
        assert "DeepSeek-V4.1-Flash" in model_options
        assert "GLM-5.2" in model_options
        assert page.get_by_label("选择工作区").is_visible()
        page.get_by_label("选择工作区").click()
        page.locator(".app-select-menu").wait_for(state="visible")
        assert page.locator(".app-select-menu .app-select-option", has_text="新建工作区").count() == 1
        page.keyboard.press("Escape")
        page.locator(".app-select-menu").wait_for(state="detached")
        shot(page, "01-home.png")
        ok("homepage is only a centered input box (workspace + model pickers, no hero cards)")

        print("== 输入框内按路径创建工作区 ==")
        choose(page, "选择工作区", "新建工作区")
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        assert dialog.locator("input").count() == 1
        dialog.locator("input").fill(dir_a)
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        page.locator(".workspace-name").filter(has_text=name_a).wait_for(state="visible")

        boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_alice'}}).then(r => r.json())"
        )
        workspace = next(w for w in boot["workspaces"] if w["name"] == name_a)
        assert Path(workspace["path"]).resolve() == Path(dir_a).resolve()
        assert page.locator(".chat-view.is-home").count() == 1
        assert selected_value(page, "选择工作区") == workspace["id"]
        assert selected_value(page, "选择模型") == boot["models"][0]["id"]
        assert not page.get_by_label("输入消息").is_disabled()
        dismiss_toast(page)
        shot(page, "02-home-workspace.png")
        ok("workspace created from existing folder path only (name = folder name)")

        print("== 真实模型 + ReAct 工具调用 ==")
        prompt = (
            "请严格按顺序使用工具：先调用 write_file 在当前工作区创建 hello.txt，"
            "content 写 Hello from web-agent；等工具返回后，再调用 read_file 读取 hello.txt 确认内容。"
            "最后用一句中文告诉我结果。"
        )
        before = page.locator(".message.assistant .assistant-footer").count()
        page.get_by_label("输入消息").fill(prompt)
        page.get_by_label("输入消息").press("Enter")
        page.locator(".tool-card").first.wait_for(state="visible", timeout=180_000)
        wait_for_real_reply(page, before)
        assert page.locator(".chat-view.is-home").count() == 0
        tool_names = page.locator(".tool-card .tool-name").all_inner_texts()
        assert "write_file" in tool_names and "read_file" in tool_names, tool_names
        statuses = page.locator(".tool-card .tool-status").all_inner_texts()
        assert all("调用完成" in status for status in statuses), statuses
        last_assistant = page.locator(".message.assistant").last
        assert "hello" in last_assistant.locator(".assistant-content").inner_text().lower()
        assert "DeepSeek" in last_assistant.locator(".assistant-footer").inner_text()
        assert (Path(dir_a) / "hello.txt").read_text(encoding="utf-8").strip() == "Hello from web-agent"
        assert page.get_by_label("选择权限模式").is_visible()
        assert selected_value(page, "选择权限模式") == "auto"
        shot(page, "03-react-tool-call.png")
        ok("real DeepSeek ReAct loop wrote + read hello.txt; page switched from home to conversation")

        print("== 侧栏行内重命名工作区 ==")
        group = workspace_group(page, name_a)
        group.get_by_role("button", name=f"重命名工作区 {name_a}").click()
        rename_input = page.locator(".workspace-rename-input")
        rename_input.wait_for(state="visible")
        rename_input.fill("不应保存的名称")
        rename_input.press("Escape")
        page.locator(".workspace-rename-input").wait_for(state="detached")
        assert page.locator(".workspace-name").filter(has_text=name_a).count() == 1

        workspace_group(page, name_a).get_by_role("button", name=f"重命名工作区 {name_a}").click()
        rename_input = page.locator(".workspace-rename-input")
        rename_input.wait_for(state="visible")
        rename_input.fill(renamed_a)
        rename_input.press("Enter")
        page.locator(".workspace-name").filter(has_text=renamed_a).wait_for(state="visible")
        page.get_by_text("工作区已重命名").wait_for(state="visible")
        renamed_boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_alice'}}).then(r => r.json())"
        )
        assert next(w for w in renamed_boot["workspaces"] if w["id"] == workspace["id"])["name"] == renamed_a
        assert page.locator(".header-inner .workspace-label").inner_text().strip() == renamed_a
        dismiss_toast(page)
        shot(page, "04-renamed.png")
        ok("inline sidebar rename: Esc cancels, Enter saves through API and updates header/composer")

        print("== 第二个工作区 + 输入框切换工作区 ==")
        # 已有会话的输入区显示的是「本会话的工作区」菜单；要选/建新会话的主工作区先回到首页
        page.locator(".new-chat").first.click()
        page.locator(".chat-view.is-home").wait_for(state="visible")
        create_workspace_from_composer(page, dir_b)
        page.locator(".workspace-name").filter(has_text=name_b).wait_for(state="visible")
        page.locator(".chat-view.is-home").wait_for(state="visible")
        boot2 = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_alice'}}).then(r => r.json())"
        )
        ws_b = next(w for w in boot2["workspaces"] if w["name"] == name_b)
        assert ws_b["name"] == name_b
        assert selected_value(page, "选择工作区") == ws_b["id"]
        choose(page, "选择工作区", renamed_a)
        assert selected_value(page, "选择工作区") == workspace["id"]
        assert page.locator(".chat-view.is-home").count() == 1
        workspace_group(page, renamed_a).locator(".conv-item").first.click()
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        dismiss_toast(page)
        shot(page, "05-two-workspaces.png")
        ok("composer workspace picker switches workspaces; sidebar conversation loads its history")

        print("== URL 与会话同步：刷新 / 新会话 / 后退 ==")
        conversation = next(
            item for item in boot2["conversations"] if item["workspaceId"] == workspace["id"]
        )
        assert page.url.endswith(f"/c/{conversation['id']}"), page.url
        page.reload(wait_until="networkidle")
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        assert page.locator(".chat-view.is-home").count() == 0
        assert page.url.endswith(f"/c/{conversation['id']}")
        ok("URL carries the conversation id; reload restores the same conversation")

        page.locator(".new-chat").first.click()
        page.locator(".chat-view.is-home").wait_for(state="visible")
        assert page.url.rstrip("/") == BASE, page.url
        page.reload(wait_until="networkidle")
        page.locator(".chat-view.is-home").wait_for(state="visible")
        assert page.locator(".message-list").count() == 0
        assert selected_value(page, "选择工作区") == workspace["id"]
        assert page.locator(".user-select").input_value() == "usr_alice"
        ok("new chat resets the URL to / and reload lands on the empty home")

        page.go_back(wait_until="networkidle")
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert page.url.endswith(f"/c/{conversation['id']}")
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        ok("browser back restores the conversation from the URL")

        print("== 切换 Bob + EventSource 回归 ==")
        page.get_by_label("切换用户").select_option("usr_bob")
        page.wait_for_function(
            "(name) => !Array.from(document.querySelectorAll('.workspace-name')).some((el) => el.textContent?.includes(name))",
            arg=renamed_a,
            timeout=15_000,
        )
        assert page.locator(".chat-view.is-home").count() == 1
        assert page.locator(".user-select").input_value() == "usr_bob"
        bob_boot = page.evaluate(
            "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_bob'}}).then(r => r.json())"
        )
        assert bob_boot["user"]["username"] == "bob"
        assert all(w["id"] != workspace["id"] for w in bob_boot["workspaces"])

        create_workspace_from_composer(page, dir_c)
        page.locator(".workspace-name").filter(has_text=name_c).wait_for(state="visible")
        bob_ws = next(
            w
            for w in page.evaluate(
                "() => fetch('/api/bootstrap', {headers: {'x-user-id': 'usr_bob'}}).then(r => r.json())"
            )["workspaces"]
            if w["name"] == name_c
        )
        assert page.locator(".chat-view.is-home").count() == 1
        bob_before = page.locator(".message.assistant .assistant-footer").count()
        page.get_by_label("输入消息").fill("请只回复：pong。不要调用任何工具。")
        page.get_by_label("输入消息").press("Enter")
        wait_for_real_reply(page, bob_before)
        assert page.locator(".reconnect-hint").count() == 0
        assert page.locator(".send-button.stop").count() == 0
        assert "pong" in page.locator(".message.assistant").last.inner_text().lower()
        dismiss_toast(page)
        shot(page, "06-bob-reply.png")
        ok("Bob creates a workspace and streams a reply (EventSource query user auth)")

        page.get_by_label("切换用户").select_option("usr_alice")
        page.wait_for_function(
            "(name) => Array.from(document.querySelectorAll('.workspace-name')).some((el) => el.textContent?.includes(name))",
            arg=renamed_a,
            timeout=15_000,
        )
        assert page.locator(".chat-view.is-home").count() == 1
        assert page.locator(".workspace-name").filter(has_text=name_c).count() == 0
        workspace_group(page, renamed_a).locator(".conv-item").first.click()
        page.locator(".message.assistant .assistant-footer").last.wait_for(state="visible", timeout=20_000)
        assert "hello" in page.locator(".message.assistant").last.inner_text().lower()
        ok("switching back to Alice restores her workspace list and conversation history")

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
        mpage.get_by_label("输入消息").wait_for(state="attached")
        mpage.locator(".chat-view.is-home").wait_for(state="visible")
        shot(mpage, "07-mobile-home.png")
        mpage.get_by_role("button", name="打开侧栏").click()
        mpage.locator(".sidebar.open").wait_for(state="visible")
        mpage.wait_for_function(
            "() => (document.querySelector('.sidebar')?.getBoundingClientRect().x ?? -999) >= -1",
            timeout=3000,
        )
        shot(mpage, "08-mobile-sidebar.png")
        mobile.close()
        ok("mobile pure-input home + workspace sidebar")

        context.close()
        browser.close()

    cleanup = {"dirs": [dir_a, dir_b, dir_c], "stamp": stamp, "renamedA": renamed_a}
    (OUT / "ui-cleanup.json").write_text(
        json.dumps(cleanup, ensure_ascii=False), encoding="utf-8"
    )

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
