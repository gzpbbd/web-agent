"""Browser smoke test for the ask_user question composer (v7+ interaction).

Covers: the question card replaces the composer (no modal over the chat),
single-select options + submit with a real model run, multi-question paging with
multi-select + free text, skipping, and the stored structured answers.

Requires engine (4130) + admin (4330) + Vite (5180) (override with WEB_URL /
ADMIN_URL) and a real model key. Run: python scripts/ui-check-ask-user.py
(screenshots -> .local-artifacts/ui-ask-user/)
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

BASE = os.environ.get("WEB_URL", "http://127.0.0.1:5180")
MODEL_LABEL = os.environ.get("UI_MODEL_LABEL", "GLM-5.4")
DB = os.environ.get("UI_DB", "webagent_ask_user")
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local-artifacts" / "ui-ask-user"
OUT.mkdir(parents=True, exist_ok=True)

passed = 0


def ok(name: str) -> None:
    global passed
    passed += 1
    print(f"  PASS {name}")


def shot(page: Page, name: str) -> None:
    page.screenshot(path=str(OUT / name), full_page=False)


def psql(sql: str) -> str:
    result = subprocess.run(
        ["docker", "exec", "webagent-postgres", "psql", "-U", "webagent", "-d", DB, "-tAc", sql],
        capture_output=True, text=True, encoding="utf8", check=True,
    )
    return result.stdout.strip()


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


def login(page: Page, account: str, password: str) -> None:
    page.get_by_label("用户名或邮箱").fill(account)
    page.get_by_label("密码").fill(password)
    page.get_by_role("button", name="登录").click()


def choose(page: Page, label: str, option_text: str) -> None:
    """Picks an option from an AppSelect (custom dropdown, not a native <select>)."""
    page.get_by_label(label).click()
    page.locator(".app-select-menu").wait_for(state="visible")
    page.locator(".app-select-menu .app-select-option", has_text=option_text).first.click()
    page.locator(".app-select-menu").wait_for(state="detached")


def insert_question(thread_id: str, question_id: str, questions: list[dict]) -> None:
    payload = json.dumps(questions, ensure_ascii=False).replace("'", "''")
    psql(
        "INSERT INTO engine_user_questions (id, run_id, thread_id, questions) "
        f"VALUES ('{question_id}', 'run-ui-test', '{thread_id}', '{payload}'::jsonb)"
    )


def main() -> None:
    console_errors: list[str] = []
    page_errors: list[str] = []
    workspace_dir = tempfile.mkdtemp(prefix="webagent-ui-ask-")
    stamp = int(time.time()) % 100000

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        page = context.new_page()
        page.set_default_timeout(30_000)
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        print("== 准备：登录 + 工作区 + 模型 ==")
        page.goto(BASE, wait_until="networkidle")
        login(page, "alice", "webagent123")
        page.locator(".composer").wait_for(state="visible")
        choose(page, "选择工作区", "新建工作区")
        dialog = page.get_by_role("dialog")
        dialog.wait_for(state="visible")
        dialog.locator("input").fill(workspace_dir)
        dialog.get_by_role("button", name="创建工作区").click()
        dialog.wait_for(state="hidden")
        choose(page, "选择模型", MODEL_LABEL)

        print("== 真实模型触发 ask_user：输入区提问卡 + 选项提交 ==")
        before = completed_count(page)
        page.get_by_label("输入消息").fill(
            "请调用 ask_user 工具问我一个问题：最喜欢哪种颜色？"
            "给两个选项（label 分别为 蓝色、绿色，各带一句 description），header 写 颜色。"
            "拿到回答后，最终只回复我回答的颜色，不要加其它文字。"
        )
        page.get_by_label("输入消息").press("Enter")
        card = page.locator(".question-card")
        card.wait_for(state="visible", timeout=180_000)
        assert card.locator(".q-title").inner_text().strip() != ""
        assert "颜色" in card.inner_text()
        # The card takes over the composer slot: no modal, chat stays visible.
        assert page.locator(".approval-modal").count() == 0
        assert page.locator(".composer").count() == 0
        assert page.locator(".message.user").count() >= 1
        page.wait_for_timeout(250)
        shot(page, "ask-01-question-card.png")
        ok("ask_user renders an inline question card in the composer slot (no modal)")

        card.get_by_role("radio", name="蓝色").click()
        assert card.get_by_role("radio", name="蓝色").get_attribute("aria-checked") == "true"
        page.wait_for_timeout(250)
        shot(page, "ask-02-option-picked.png")
        card.get_by_role("button", name="提交回答").click()
        card.wait_for(state="detached")
        wait_for_reply(page, before)
        reply = page.locator(".message.assistant").last.inner_text()
        assert "蓝色" in reply, reply
        page.locator(".composer").wait_for(state="visible")
        ok("picked option reaches the agent and the run continues to the reply")

        print("== 轨迹抽屉：question.* 步骤 ==")
        page.get_by_role("button", name="查看执行轨迹").click()
        page.locator(".trace-drawer").wait_for(state="visible")
        page.locator(".step.kind-approval").first.wait_for(state="visible")
        titles = page.locator(".step.kind-approval .step-title").all_inner_texts()
        assert "向用户提问" in titles and "用户已回答" in titles, titles
        page.wait_for_timeout(200)
        shot(page, "ask-06-trace.png")
        page.locator(".trace-drawer .icon-button").click()
        page.locator(".trace-drawer").wait_for(state="detached")
        ok("trace drawer lists the question and answer steps")

        thread_id = page.url.rstrip("/").split("/")[-1]
        assert len(thread_id) > 10, page.url

        print("== 多题（单选 + 多选 + 自由输入）==")
        insert_question(thread_id, f"ui-multi-{stamp}", [
            {
                "id": "theme",
                "header": "主题",
                "question": "用浅色还是深色主题？",
                "options": [
                    {"label": "浅色", "description": "默认白底，长时间阅读更清爽"},
                    {"label": "深色", "description": "低光环境更省眼"},
                ],
            },
            {
                "id": "toppings",
                "header": "配料",
                "question": "选几个配料？",
                "multiSelect": True,
                "options": [{"label": "珍珠"}, {"label": "椰果"}, {"label": "布丁"}],
            },
        ])
        card = page.locator(".question-card")
        card.wait_for(state="visible", timeout=20_000)
        assert page.locator(".composer").count() == 0
        assert card.locator(".q-step").inner_text().strip() == "1 / 2"
        assert "主题" in card.locator(".q-title").inner_text()
        page.reload(wait_until="networkidle")
        card = page.locator(".question-card")
        card.wait_for(state="visible", timeout=20_000)
        assert card.locator(".q-step").inner_text().strip() == "1 / 2"
        page.wait_for_timeout(250)
        shot(page, "ask-03-multi-first.png")
        card.get_by_role("radio", name="深色").click()
        card.get_by_role("button", name="下一题").click()
        assert card.locator(".q-step").inner_text().strip() == "2 / 2"
        assert "配料" in card.locator(".q-title").inner_text()
        card.get_by_role("checkbox", name="珍珠").click()
        card.get_by_role("checkbox", name="布丁").click()
        assert card.get_by_role("checkbox", name="珍珠").get_attribute("aria-checked") == "true"
        card.get_by_label("你的回答").fill("少冰")
        page.wait_for_timeout(250)
        shot(page, "ask-04-multi-second.png")
        card.get_by_role("button", name="提交回答").click()
        card.wait_for(state="detached")
        page.wait_for_timeout(600)
        stored = json.loads(psql(f"SELECT answers::text FROM engine_user_questions WHERE id = 'ui-multi-{stamp}'"))
        assert stored == [
            {"id": "theme", "selected": ["深色"]},
            {"id": "toppings", "selected": ["珍珠", "布丁"], "custom": "少冰"},
        ], stored
        assert psql(f"SELECT status FROM engine_user_questions WHERE id = 'ui-multi-{stamp}'") == "answered"
        ok("multi-question paging, multi-select and custom text store structured answers")

        print("== 跳过提问 ==")
        insert_question(thread_id, f"ui-skip-{stamp}", [
            {"id": "q1", "question": "演示跳过的问题", "options": [{"label": "好"}]},
        ])
        card = page.locator(".question-card")
        card.wait_for(state="visible", timeout=20_000)
        page.wait_for_timeout(250)
        shot(page, "ask-05-before-skip.png")
        card.get_by_role("button", name="跳过提问").click()
        card.wait_for(state="detached")
        page.wait_for_timeout(600)
        assert psql(f"SELECT status FROM engine_user_questions WHERE id = 'ui-skip-{stamp}'") == "skipped"
        assert psql(f"SELECT coalesce(answers::text, 'null') FROM engine_user_questions WHERE id = 'ui-skip-{stamp}'") == "null"
        page.locator(".composer").wait_for(state="visible")
        ok("skipping resolves the question as skipped and restores the composer")

        print(f"\n{passed} checks passed · screenshots in {OUT}")
        if page_errors:
            print("page errors:", page_errors)
        real_console = [e for e in console_errors if "favicon" not in e]
        if real_console:
            print("console errors:", real_console[:5])
        browser.close()


if __name__ == "__main__":
    main()
