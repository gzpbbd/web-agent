"""Browser smoke test for the v6 interaction features (auth, models, messages).

Covers: login page + wrong password, register with email code (dev mode),
account menu + logout, message time, per-answer fork / retry buttons,
window-level drag & drop upload, sidebar rename / delete, settings dialog
(model list + add/delete), export markdown download.

Requires engine (4110) + admin (4310) + Vite (5174) and a real model key.
Run: python scripts/ui-check-v6.py   (screenshots -> .local-artifacts/ui-v6/)
"""

from __future__ import annotations

import os
import re
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

BASE = os.environ.get("WEB_URL", "http://127.0.0.1:5174")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui-v6"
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


def login(page: Page, account: str, password: str) -> None:
    page.get_by_label("用户名或邮箱").fill(account)
    page.get_by_label("密码").fill(password)
    page.get_by_role("button", name="登录").click()


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []
    stamp = int(time.time()) % 100000
    new_user = f"v6user{stamp}"
    new_email = f"{new_user}@example.com"
    new_password = "v6-password-123"
    reset_password = "v6-reset-password-456"

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN", accept_downloads=True)
        page = context.new_page()
        page.set_default_timeout(20_000)
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("dialog", lambda dialog: dialog.accept())

        print("== 登录页 ==")
        page.goto(BASE, wait_until="networkidle")
        page.get_by_role("heading", name=re.compile("登录")).wait_for(state="visible")
        shot(page, "v6-01-login.png")
        ok("signed-out visitors land on the login page")

        login(page, "alice", "definitely-wrong")
        page.locator(".auth-error").wait_for(state="visible")
        ok("wrong password shows an inline error")

        print("== 注册（邮箱验证码，dev 模式回显）==")
        page.get_by_role("button", name="注册", exact=True).click()
        page.get_by_label("用户名").fill(new_user)
        page.get_by_label("邮箱", exact=True).fill(new_email)
        page.get_by_role("button", name="发送验证码").click()
        page.locator(".auth-devcord").wait_for(state="visible")
        code = page.locator(".auth-devcord b").inner_text().strip()
        assert re.fullmatch(r"\d{6}", code), code
        page.get_by_label("邮箱验证码").fill(code)
        page.get_by_label("密码", exact=True).fill(new_password)
        page.get_by_label("确认密码").fill(new_password)
        shot(page, "v6-02-register.png")
        page.get_by_role("button", name="注册并登录").click()
        page.locator(".composer").wait_for(state="visible")
        page.locator(".onboarding").wait_for(state="visible")
        assert "还没有模型配置" in page.locator(".onboarding").inner_text()
        shot(page, "v6-02b-new-user-onboarding.png")
        page.get_by_role("button", name="去添加模型").click()
        page.locator(".settings-modal").wait_for(state="visible")
        page.locator(".settings-nav button.active", has_text="模型").wait_for(state="visible")
        page.locator(".settings-close").click()
        page.locator(".settings-modal").wait_for(state="detached")
        page.wait_for_timeout(400)
        ok("register with email code signs in; a new account is guided to add a model")

        print("== 账号菜单 / 退出登录 ==")
        page.get_by_role("button", name="账号菜单").click()
        page.locator(".account-menu").wait_for(state="visible")
        assert f"@{new_user}" in page.locator(".account-menu").inner_text()
        shot(page, "v6-03-account-menu.png")
        page.get_by_role("menuitem", name="退出登录").click()
        page.get_by_role("heading", name=re.compile("登录")).wait_for(state="visible")
        ok("account menu shows the profile and can sign out")

        print("== 忘记密码（邮箱验证码重置）+ 邮箱登录 ==")
        page.get_by_role("button", name="忘记密码？").click()
        page.get_by_label("注册邮箱").fill(new_email)
        page.get_by_role("button", name="发送验证码").click()
        page.locator(".auth-devcord").wait_for(state="visible")
        reset_code = page.locator(".auth-devcord b").inner_text().strip()
        assert re.fullmatch(r"\d{6}", reset_code), reset_code
        page.locator(".auth-code-row input").fill(reset_code)
        page.get_by_label("新密码", exact=True).fill(reset_password)
        page.get_by_label("确认新密码").fill(reset_password)
        page.get_by_role("button", name="重置密码").click()
        page.get_by_role("heading", name=re.compile("登录")).wait_for(state="visible")
        login(page, new_email, reset_password)
        page.locator(".composer").wait_for(state="visible")
        ok("forgot-password resets via email code and the email address works as login account")
        page.get_by_role("button", name="账号菜单").click()
        page.get_by_role("menuitem", name="退出登录").click()
        page.get_by_role("heading", name=re.compile("登录")).wait_for(state="visible")

        print("== alice 登录 ==")
        login(page, "alice", "webagent123")
        page.locator(".composer").wait_for(state="visible")
        page.wait_for_timeout(800)
        assert page.url.rstrip("/") == BASE.rstrip("/"), page.url
        ok("login with username lands on the app")

        print("== 发一条消息：时间 + 分叉在回答下方 ==")
        prompt = "只回复两个字：收到。不要调用任何工具。"
        page.get_by_label("输入消息").fill(prompt)
        page.get_by_label("输入消息").press("Enter")
        wait_for_reply(page, 0)
        assert "/c/" in page.url, page.url
        user_time = page.locator(".message.user .msg-time").first.inner_text().strip()
        assistant_time = page.locator(".message.assistant .msg-time").first.inner_text().strip()
        assert re.fullmatch(r"(今天 \d{2}:\d{2}|\d+月\d+日 \d{2}:\d{2}|\d{4}年\d+月\d+日 \d{2}:\d{2})", user_time), user_time
        assert re.fullmatch(r"(今天 \d{2}:\d{2}|\d+月\d+日 \d{2}:\d{2}|\d{4}年\d+月\d+日 \d{2}:\d{2})", assistant_time), assistant_time
        assert "分叉" not in page.locator(".message.user").first.inner_text()
        footer = page.locator(".message.assistant .assistant-footer").first
        footer.get_by_role("button", name="从这条回答分叉新会话").wait_for(state="attached")
        footer.get_by_role("button", name="重新生成这条回答").wait_for(state="attached")
        page.locator(".message.assistant").first.hover()
        shot(page, "v6-04-message-time-actions.png")
        ok("messages show their time; fork + retry live under the assistant answer")

        print("== 重新生成 ==")
        before_text = page.locator(".message.assistant").last.inner_text()
        page.locator(".message.assistant .assistant-footer").last.get_by_role("button", name="重新生成这条回答").click()
        page.wait_for_timeout(1200)
        wait_for_reply(page, 0)
        assert page.locator(".message.user").count() == 1, "retry must keep exactly one user message"
        assert page.locator(".message.assistant").count() == 1, "retry must replace the previous answer"
        after_text = page.locator(".message.assistant").last.inner_text()
        assert after_text != before_text or "收到" in after_text
        ok("retry regenerates the answer and keeps the user message")

        print("== 从回答下方分叉 ==")
        url_before = page.url
        page.locator(".message.assistant .assistant-footer").last.get_by_role(
            "button", name="从这条回答分叉新会话"
        ).click()
        page.wait_for_function("(before) => location.href !== before", arg=url_before)
        page.locator(".message.assistant .assistant-footer").first.wait_for(state="visible")
        assert page.locator(".message.user").count() == 1
        assert page.locator(".message.assistant").count() == 1
        shot(page, "v6-04b-forked.png")
        ok("fork under an assistant answer opens a new conversation with that history")

        print("== 全窗口拖拽上传 ==")
        page.evaluate(
            """() => {
                const dt = new DataTransfer();
                dt.items.add(new File(["drag-drop payload"], "dropped-note.md", { type: "text/markdown" }));
                window.__dt = dt;
                window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true }));
                window.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true }));
            }"""
        )
        page.locator(".drop-overlay").wait_for(state="visible", timeout=3000)
        shot(page, "v6-05-drop-overlay.png")
        page.evaluate(
            """() => {
                window.dispatchEvent(new DragEvent("drop", { dataTransfer: window.__dt, bubbles: true }));
            }"""
        )
        page.locator(".attachment-chip").wait_for(state="visible")
        assert "dropped-note.md" in page.locator(".attachment-chip").inner_text()
        page.locator(".drop-overlay").wait_for(state="detached")
        shot(page, "v6-06-dropped-file.png")
        ok("dragging a file anywhere shows the overlay and attaches on drop")
        page.locator(".attachment-chip button").first.click()
        page.locator(".attachment-chip").wait_for(state="detached")

        print("== 导出 Markdown ==")
        with page.expect_download() as download_info:
            page.get_by_role("button", name="导出对话").click()
        download = download_info.value
        assert download.suggested_filename.endswith(".md"), download.suggested_filename
        ok("header export downloads the transcript as Markdown")

        print("== 侧栏重命名 / 删除会话 ==")
        row = page.locator(".conv-row").first
        row.hover()
        row.get_by_role("button", name=re.compile("重命名会话")).click()
        renamed = f"v6 改名后的会话 {stamp}"
        page.locator(".conv-rename-input").fill(renamed)
        page.locator(".conv-rename-input").press("Enter")
        page.locator(".conv-item", has_text=renamed).wait_for(state="visible")
        ok("inline rename in the sidebar updates the conversation title")
        shot(page, "v6-07-sidebar-renamed.png")

        print("== 设置：模型配置 ==")
        page.get_by_role("button", name="账号菜单").click()
        page.get_by_role("menuitem", name="设置").click()
        page.locator(".settings-modal").wait_for(state="visible")
        page.locator(".settings-nav button", has_text="模型").click()
        page.locator(".model-row").first.wait_for(state="visible")
        assert page.locator(".model-row").count() >= 1
        shot(page, "v6-08-settings-models.png")
        page.get_by_role("button", name="添加模型").click()
        form = page.locator(".model-form.card")
        form.wait_for(state="visible")
        form.get_by_label("名称").fill("v6 测试模型")
        form.get_by_label("模型 ID").fill("example-model")
        form.get_by_label("Base URL").fill("https://api.example.com")
        form.get_by_label("API Key").fill("sk-v6-test-key-123456")
        form.get_by_role("button", name="保存").click()
        page.locator(".model-row", has_text="v6 测试模型").wait_for(state="visible")
        shot(page, "v6-09-settings-model-added.png")
        row = page.locator(".model-row", has_text="v6 测试模型")
        row.get_by_role("button", name=re.compile("删除模型")).click()
        page.locator(".model-row", has_text="v6 测试模型").wait_for(state="detached")
        page.locator(".settings-nav button", has_text="账号").click()
        page.locator(".info-card").wait_for(state="visible")
        shot(page, "v6-10-settings-account.png")
        page.locator(".settings-close").click()
        page.locator(".settings-modal").wait_for(state="detached")
        page.wait_for_timeout(400)
        ok("settings dialog manages per-account models and account info")

        print("== 删除会话 ==")
        row = page.locator(".conv-row", has_text=renamed).first
        row.hover()
        row.get_by_role("button", name=re.compile("删除会话")).click()
        page.locator(".conv-item", has_text=renamed).wait_for(state="detached")
        ok("sidebar delete removes the conversation")

        assert not page_errors, page_errors
        unexpected = [e for e in console_errors if "401" not in e]
        assert not unexpected, unexpected
        browser.close()

    print(f"\n{passed} checks passed. screenshots -> {OUT}")


if __name__ == "__main__":
    main()
