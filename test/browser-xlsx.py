from playwright.sync_api import sync_playwright, expect
import json

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless=True)
    page = browser.new_page(viewport={'width': 1512, 'height': 1000})
    errors, writes = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: writes.append(request.url) if request.method == 'POST' else None)
    page.goto('http://127.0.0.1:4173/')
    expect(page.get_by_role('combobox', name='选择管理项目')).to_be_enabled(timeout=120000)
    page.locator('[data-nav="logs"]').click()
    page.locator('.log-entry').first.wait_for(timeout=120000)
    page.locator('[data-action="revision-detail"]').first.click()
    page.locator('#revision-content .revision-paths').wait_for(timeout=120000)
    buttons = page.locator('[data-action="xlsx-detail"]')
    if buttons.count() == 0:
        page.get_by_role('button', name='关闭', exact=True).click()
        for button in page.locator('[data-action="revision-detail"]').all()[1:15]:
            button.click()
            page.locator('#revision-content .revision-paths').wait_for(timeout=120000)
            if page.locator('[data-action="xlsx-detail"]').count():
                break
            page.get_by_role('button', name='关闭', exact=True).click()
    page.locator('[data-action="xlsx-detail"]').first.click()
    page.locator('.workbook-grid').wait_for(timeout=120000)
    assert not page.locator('#xlsx-content .form-error').count()
    page.locator('.workbook-changed .workbook-cell').first.click()
    expect(page.locator('#workbook-value')).to_contain_text('修改前：')
    first_column = page.get_by_role('button', name='首列', exact=True)
    if not first_column.evaluate('(button) => button.disabled'):
        first_column.click()
        page.locator('.workbook-grid').wait_for(timeout=120000)
    expect(page.locator('.workbook-grid thead tr').first.get_by_role('columnheader', name='A', exact=True)).to_be_visible()
    page.screenshot(path='/tmp/svn-console-xlsx-grid.png')
    page.get_by_role('button', name='修改前', exact=True).click()
    assert page.locator('.grid-new').count() == 0
    page.get_by_role('button', name='修改后', exact=True).click()
    page.get_by_role('button', name='对比', exact=True).click()
    next_columns = page.get_by_role('button', name='后16列', exact=True)
    if not next_columns.evaluate('(button) => button.disabled'):
        next_columns.click()
        page.locator('.workbook-grid').wait_for(timeout=120000)
        expect(page.locator('.workbook-grid thead tr').first.get_by_role('columnheader', name='Q', exact=True)).to_be_visible()
        page.get_by_role('button', name='首列', exact=True).click()
        page.locator('.workbook-grid').wait_for(timeout=120000)
    page.get_by_role('button', name='全部行', exact=True).click()
    page.locator('.workbook-grid').wait_for(timeout=120000)
    page.get_by_role('button', name='仅变化行', exact=True).click()
    page.locator('.workbook-grid').wait_for(timeout=120000)
    page.set_viewport_size({'width': 390, 'height': 844})
    assert not page.evaluate('document.documentElement.scrollWidth > innerWidth')
    expect(page.locator('.workbook-scroll')).to_be_visible()
    page.set_viewport_size({'width': 1512, 'height': 1000})
    summary = page.locator('#xlsx-content').inner_text()[:1500]
    page.get_by_role('button', name='返回提交详情').click()
    page.locator('#revision-content .revision-paths').wait_for(timeout=120000)
    page.keyboard.press('Escape')
    expect(page.locator('dialog')).not_to_be_visible()
    assert not errors, errors
    assert not writes, writes
    print(json.dumps({'xlsxDetail': 'passed', 'returnAndClose': 'passed', 'pageErrors': errors, 'realWrites': writes, 'summary': summary}, ensure_ascii=False))
    browser.close()
