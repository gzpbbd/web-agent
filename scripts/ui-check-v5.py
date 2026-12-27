"""Browser smoke test for the v5 interaction features (real model).

Covers: attachment upload + chips, trace drawer (steps / LLM request / HTTP),
conversation fork, ask_user dialog and the manual-approval dialog.

Requires engine (4101) + admin (4301) + Vite (5174) on the v5 test ports and
Playwright. Run: python scripts/ui-check-v5.py  (screenshots -> .local-artifacts/ui-v5/)
"""

from __future__ import annotations

import os
import tempfile
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

BASE = os.environ.get("WEB_URL", "http://127.0.0.1:5174")
MODEL_LABEL = os.environ.get("UI_MODEL_LABEL", "GLM-5.4")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui-v5"
OUT.mkdir(parents=True, exist_ok=True)

passed = 0


def ok(name: str) -> None:
    global passed
    passed += 1
    print(f"  PASS {name}")


def shot(page: Page, name: str) -> None:
    page.screenshot(path=str(OUT / name), full_page=False)


def wait_for_reply(page: Page, before: int, timeout: float = 300.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        error = page.locator(".run-error")
        if error.count() > 0 and error.first.is_visible():
            raise AssertionError(f"model run failed: {error.first.inner_text()}")
        done = page.locator(".message.assistant .assistant-footer").count()
        streaming = page.locator(".assistant-avatar.pulsing").count()
        if done > before and streaming == 0:
            return
        page.wait_for_timeout(500)
    raise TimeoutError("assistant reply did not complete")


def completed_count(page: Page) -> int:
    return page.locator(".message.assistant .assistant-footer").count()


def choose(page: Page, label: str, option_text: str) -> None:
    """Picks an option from an AppSelect (custom dropdown, not a native <select>)."""
    page.get_by_label(label).click()
    page.locator(".app-select-menu").wait_for(state="visible")
    page.locator(".app-select-menu .app-select-option", has_text=option_text).first.click()
    page.locator(".app-select-menu").wait_for(state="detached")


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []
    workspace_dir = tempfile.mkdtemp(prefix="webagent-ui-v5-")
    secret = f"cobalt-{int(time.time()) % 100000}"
    upload = Path(workspace_dir) / "brief.md"
    upload.write_text(f"release codename: {secret}\n", encoding="utf8")

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        page = context.new_page()
        page.set_default_timeout(30_000)
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        print("== 准备：工作区 + 模型 ==")
        page.goto(BASE, wait_until="networkidle")
        page.get_by_label("输入消息").wait_for(state="attached", timeout=20_000)
        choose(page, "选择工作区", "新建工作区")
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.locator("input").fill(workspace_dir)
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        choose(page, "选择模型", MODEL_LABEL)

        print("== 附件上传 + 读取 ==")
        before = completed_count(page)
        page.locator(".file-input").set_input_files(str(upload))
        page.locator(".attachment-chip").wait_for(state="visible")
        assert "brief.md" in page.locator(".attachment-chip").inner_text()
        shot(page, "v5-01-attachment-chip.png")
        ok("upload button queues a file chip in the composer")
        page.get_by_label("输入消息").fill("请用 read_file 读取我上传的附件，然后只回复文件里 release codename 的值，不要加其它文字。")
        page.get_by_label("输入消息").press("Enter")
        wait_for_reply(page, before)
        reply = page.locator(".message.assistant").last.inner_text()
        assert secret in reply, reply
        assert page.locator(".message.user .user-file").count() == 1
        assert page.locator(".attachment-chip").count() == 0
        shot(page, "v5-02-reply-with-attachment.png")
        ok("attachment path reaches the agent; user bubble shows a file chip")

        print("== 执行轨迹抽屉 ==")
        page.get_by_role("button", name="查看执行轨迹").click()
        page.locator(".trace-drawer").wait_for(state="visible")
        page.locator(".step.kind-tool").first.wait_for(state="visible")
        assert page.locator(".step.kind-tool .step-title").first.inner_text() == "read_file"
        shot(page, "v5-03-trace-steps.png")
        ok("trace drawer lists tool steps with status and duration")
        page.get_by_role("tab", name="LLM 请求").click()
        page.locator(".request-pane .code").wait_for(state="visible")
        body = page.locator(".request-pane .code").inner_text()
        assert '"role": "system"' in body and "web-agent" in body
        assert page.locator(".badge.http-log").count() == 1
        shot(page, "v5-04-trace-request.png")
        ok("trace drawer shows the recorded LLM request body (http-log source)")
        page.get_by_role("tab", name="HTTP").click()
        page.locator(".log-row").first.wait_for(state="visible")
        assert page.locator(".log-detail .code").count() == 2
        shot(page, "v5-05-trace-http.png")
        ok("trace drawer lists HTTP exchanges with request / response bodies")
        page.locator(".trace-drawer .icon-button").click()
        page.locator(".trace-drawer").wait_for(state="detached")

        print("== 会话分叉 ==")
        source_url = page.url
        page.get_by_role("button", name="分叉会话").click()
        page.wait_for_function(f"location.href !== {source_url!r}", timeout=20_000)
        page.locator(".message.user").first.wait_for(state="visible")
        page.wait_for_function("document.querySelectorAll('.message.user').length === 1 && document.querySelectorAll('.message.assistant').length === 1")
        assert page.locator(".message.user .user-file").count() == 1
        assert "分叉" in page.locator(".chat-header .title").inner_text()
        shot(page, "v5-06-forked.png")
        ok("header fork creates a copy of the conversation history")

        print("== ask_user 对话框（manual 模式）==")
        choose(page, "选择权限模式", "手动审批")
        page.wait_for_timeout(400)
        before = completed_count(page)
        page.get_by_label("输入消息").fill("请用 ask_user 工具问我一个问题：最喜欢哪种颜色？拿到回答后，最终只回复我回答的颜色。")
        page.get_by_label("输入消息").press("Enter")
        question = page.locator(".approval-modal.question")
        question.wait_for(state="visible", timeout=180_000)
        assert "颜色" in question.locator(".question-text").inner_text()
        shot(page, "v5-07-ask-user.png")
        question.locator("textarea").fill("蓝色")
        question.get_by_role("button", name="回答").click()
        question.wait_for(state="detached")
        wait_for_reply(page, before)
        assert "蓝色" in page.locator(".message.assistant").last.inner_text()
        ok("ask_user shows a question dialog and the answer flows back into the reply")

        print("== 手动审批对话框 ==")
        before = completed_count(page)
        page.get_by_label("输入消息").fill("请用 write_file 在工作区创建 color.txt，内容写 blue，然后告诉我已完成。")
        page.get_by_label("输入消息").press("Enter")
        approval = page.locator(".approval-modal:not(.question)")
        approval.wait_for(state="visible", timeout=180_000)
        assert "write_file" in approval.locator(".approval-copy").inner_text()
        shot(page, "v5-08-approval.png")
        approval.get_by_role("button", name="允许").click()
        approval.wait_for(state="detached")
        wait_for_reply(page, before)
        assert (Path(workspace_dir) / "color.txt").read_text(encoding="utf8").strip() == "blue"
        ok("manual mode gates write_file behind the approval dialog")

        # Keep the screenshots for the PR / docs; the workspace itself is disposable.
        print(f"\n{passed} checks passed · screenshots in {OUT}")
        if page_errors:
            print("page errors:", page_errors)
        real_console = [e for e in console_errors if "favicon" not in e]
        if real_console:
            print("console errors:", real_console[:5])
        browser.close()


if __name__ == "__main__":
    main()
