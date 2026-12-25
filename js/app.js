/* ===================================================================
 * [app.js]  UI 이벤트 처리 · 드래그앤드롭 · 7단계 변환 파이프라인 제어
 * ===================================================================
 * 이 파일은 화면 조작(UI)만 담당함
 *   - HWPX 생성 로직 → hwpx.js
 *   - 포맷 파싱 로직 → parsers.js
 *
 * [수정 가이드]
 *   UI 요소 ID 변경 → index.html과 이 파일의 getElementById() 동기화 필요
 *   포맷 탭/카드 추가 → index.html의 .format-card 추가 후 PARSERS(parsers.js) 업데이트
 *   파이프라인 단계 추가 → PIPELINE_STEPS 배열에 항목 추가 + index.html 스텝 요소 추가
 * ===================================================================*/

// [B1 ES 모듈 Phase 1] parsers.js / hwpx.js 공개 API import
// 자체 호스팅 JSZip/marked/XLSX는 classic <script>로 로드된 window 전역을 사용
import { fileToIR, readRows, parseMd, parseHtml, parseTxt, parseCsv, parseJson, promoteHeading } from './parsers.js';
import { buildHwpx, isNumericCell, titleScriptRuns } from './hwpx.js';
import {
    deleteDirectInputDraft, detectDirectInput, diagnoseDirectInput, DIRECT_INPUT_LIMITS,
    draftRecoveryEnabled, loadDirectInputDraft, saveDirectInputDraft, setDraftRecoveryEnabled,
} from './direct-input.js';
import {
    initWorkspace, workspaceQueueChanged, workspaceReset,
    workspaceRunCompleted, workspaceRunStarted,
    goWorkspace,
} from './workspace.js';
import { initComparePage, resetComparePage } from './compare-page.js';
import { initFormPage, resetFormPage } from './form-page.js';
import { docxStructureNotices } from './docx-audit.js';
import { checkDocument } from './doc-check.js';
// validateHwpx는 golden test의 window 재할당 패턴 지원을 위해 window에서 접근
// (hwpx.js가 window.validateHwpx = validateHwpx 로 노출하며, 테스트가 재할당 가능)

'use strict';

// ─────────────────────────────────────────────────────────────────────────
// [Analytics] 이벤트명·속성 allowlist. 파일명/본문/제목/URL은 구조적으로 전송할 수 없다.
// ─────────────────────────────────────────────────────────────────────────
const ANALYTICS_SCHEMA = Object.freeze({
    conversion_start: new Set(['format', 'font', 'paper', 'style', 'doc_type', 'heading', 'table', 'input']),
    conversion_success: new Set(['format', 'valid', 'dur_s', 'size']),
    conversion_fail: new Set(['format', 'stage']),
    // 역방향(HWP) 내보내기 — 손실 건수만 수집한다(문서 내용은 수집하지 않는다)
    hwp_export_success: new Set(['loss']),
    hwp_export_fail: new Set([]),
    pdf_print_success: new Set(['pages']),
    pdf_print_fail: new Set([]),
    workspace_sample_open: new Set(['format']),
    workspace_settings_restore: new Set(['source']),
    workspace_preset_save: new Set([]),
    workspace_history_toggle: new Set(['enabled']),
    direct_input_open: new Set([]),
    direct_input_detect: new Set(['suggested', 'selected', 'confidence', 'changed']),
    direct_input_diagnostic: new Set(['format', 'severity', 'code']),
    direct_input_draft: new Set(['action', 'size']),
});

function track(name, data) {
    const allowed = ANALYTICS_SCHEMA[name];
    if (!allowed || window.ToHwpxAnalytics?.consent() !== 'granted') return;
    const safe = {};
    for (const key of allowed) {
        if (data?.[key] == null) continue;
        safe[key] = String(data[key]).slice(0, 48);
    }
    try { window.posthog?.capture(name, safe); } catch (_) {}
}

// ─────────────────────────────────────────────────────────────────────────
// [전역 상태]
//   현재 변환 세션 정보를 저장. 페이지 리로드 시 초기화됨
//   [주의] 민감한 문서 내용은 state에 장기 저장하지 않음 (privacy)
// ─────────────────────────────────────────────────────────────────────────
const state = {
    inputMode:    'upload',            // 입력 방식: 'upload'(파일) | 'paste'(직접 입력)
    queue:        [],                  // 배치 변환 큐: [{id, file, ext, status, blob, url, fileName, validation, error}]
    file:         null,                // 현재 선택/변환 중 File 객체 (단일 참조 — 큐 길이 1과 동일 경로 호환용)
    ir:           null,                // 파싱 완료된 IR JSON
    docType:      'plain',             // 상단 제목 블록: plain(없음)|titleblock(기본)|cover-unit(표지단위)|cover-annual(표지연간)
    docSummary:   '',                  // 문서 요지 — 한글 문서 정보에만 기록(저장하지 않음)
    docKeywords:  '',                  // 키워드 — 위와 같음
    templateHeaderBg: null,            // 양식에서 가져온 표 머리행 색(RRGGBB)
    customTitle:  '',                  // 사용자가 입력한 제목 (비어 있으면 자동 기준 적용)
    titleSource:  'heading',           // 문서 제목 기준: 'heading'(문서 첫 문장/제목) | 'filename'(파일 이름) | 'custom'(직접 입력)
    docFont:      '휴먼명조',          // 출력 폰트 (기본: 휴먼명조)
    fontSize:     12,                  // 기본 글꼴 크기 (pt)
    paperSize:    'A4',                // 용지 크기: "A4" | "B5" | "Letter"
    orientation:  'portrait',          // 용지 방향: "portrait" | "landscape"
    lineSpacing:  160,                 // 줄 간격 (%)
    showHorizontalRules: false,        // 가로 구분선 표시 여부 (false면 빈 줄 처리)
    govDocIndent: false,               // 공문서 항목 들여쓰기(규정 2타) 적용 여부
    paragraphSpacing: 'normal',        // 문단 앞/뒤 간격 프리셋
    headingStyle: 'standard',          // 제목 크기/굵기 프리셋
    tableStyle: 'standard',            // 표 스타일 프리셋
    linkStyle: 'blue',                 // 링크 표시 방식
    imageMaxWidth: 100,                // 이미지 최대 폭(%)
    imageAlign: 'center',              // 이미지 정렬 (기본 가운데; 원본에 정렬이 있으면 원본 우선)
    pageNumber: 'none',                // 쪽 번호: none | center | right
    titleBodyPolicy: 'remove',         // 문서 첫 제목 본문 유지/제거
    stylePolicy: 'balanced',           // 원본 서식 처리: source|balanced|app
    pageMargins:  { top: 10, bottom: 10, left: 20, right: 20, header: 10, footer: 10 },  // 단위: mm
    autoDownload: true,                // 변환 완료 시 자동 다운로드
    isConverting: false,               // 변환 중 중복 실행 방지 플래그
    hwpxBlob:    null,                 // 미리보기용 마지막 변환 결과 Blob
    downloadUrl: null,                 // 마지막 변환 결과 Blob URL
    analysisGeneration: 0,             // 늦게 끝난 이전 파일 분석이 현재 미리보기를 덮지 못하게 하는 세대
};
let modalReturnFocus = null;
let _initialDropZoneNodes = null;

// ─────────────────────────────────────────────────────────────────────────
// [7단계 파이프라인 정의]
//   ref/hwpx-agent-loop-guide.html의 7단계 변환 흐름을 UI에 반영
//   [수정 시] 단계 추가/삭제 후 renderPipelineSteps()로 DOM을 재렌더링해야 함
// ─────────────────────────────────────────────────────────────────────────
const PIPELINE_STEPS = [
    { id: 'ingest',    label: '파일 읽기',      icon: '📥' },
    { id: 'normalize', label: 'IR 변환',        icon: '🔄' },
    { id: 'generate',  label: 'HWPX 생성',     icon: '⚙️'  },
    { id: 'validate',  label: '구조 검증',      icon: '✅'  },
    { id: 'preview',   label: '미리보기',       icon: '👁️'  },
    { id: 'repair',    label: '자동 수정',      icon: '🔧'  },
    { id: 'ship',      label: '다운로드 준비',  icon: '📦'  },
];

const SUPPORTED_EXTENSIONS = new Set([
    'md', 'markdown', 'html', 'htm', 'txt', 'text',
    'csv', 'xlsx', 'xls', 'json', 'ipynb', 'docx', 'pptx', 'hwp', 'hwpx', 'pdf',
    'odt', 'rtf', 'epub',
]);
const HWP_EXTENSIONS = new Set(['hwp', 'hwpx']);
const BINARY_EXTENSIONS = new Set(['xlsx', 'xls', 'docx', 'pptx', 'odt', 'rtf', 'hwp', 'hwpx', 'pdf', 'epub']);
const FORMAT_MAX_MB = Object.freeze({ xlsx: 20, xls: 20, pdf: 50 });
const SUPPORTED_FORMAT_LABEL = 'PDF, MD, DOCX, PPTX, HTML, CSV/XLSX, JSON, TXT, HWP, IPYNB, ODT, RTF, EPUB';
const ONBOARDING_SEEN_KEY = 'tohwpx_onboarding_seen';
const QUICK_GUIDE_HIDDEN_KEY = 'tohwpx_quick_guide_hidden';

// ─────────────────────────────────────────────────────────────────────────
// [DOM 준비 후 초기화]
//   모든 기능 초기화를 DOMContentLoaded 이후 실행
// ─────────────────────────────────────────────────────────────────────────
// 새로고침(F5) 시 브라우저의 스크롤 복원을 끄고 항상 맨 위에서 시작
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// [B1] 모듈은 항상 defer 실행 → DOMContentLoaded가 이미 발화했을 수 있음.
// 안전 패턴: readyState 확인 후 직접 실행하거나 이벤트 대기.
/** 모션 최소화 설정 여부. 장식 모션을 넣기 전에 항상 이걸 먼저 묻는다. */
function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function initScrollAnimations() {
    // 모션 최소화나 IntersectionObserver 부재 시에는 아무것도 숨기지 않는다.
    // html.js-reveal이 없으면 CSS의 숨김 규칙 자체가 적용되지 않으므로
    // 내용은 처음부터 보인다(진입 모션 때문에 본문이 사라지는 것이 최악이다).
    if (prefersReducedMotion() || typeof IntersectionObserver === 'undefined') return;

    const targets = document.querySelectorAll('.anim-target');
    if (!targets.length) return;

    document.documentElement.classList.add('js-reveal');

    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('anim-visible');
                observer.unobserve(entry.target);
            }
        });
    }, { threshold: 0.08, rootMargin: '0px 0px -32px 0px' });

    targets.forEach(el => observer.observe(el));

    // 첫 화면에 이미 들어와 있는 요소는 IntersectionObserver가 다음 프레임에
    // 알려준다. 그 사이 한 프레임이라도 비어 보이지 않게 즉시 한 번 확인한다.
    requestAnimationFrame(() => {
        for (const el of targets) {
            if (el.classList.contains('anim-visible')) continue;
            const r = el.getBoundingClientRect();
            if (r.top < window.innerHeight && r.bottom > 0) {
                el.classList.add('anim-visible');
                observer.unobserve(el);
            }
        }
    });

    // 안전망: 무슨 이유로든 관찰이 동작하지 않아도 내용은 반드시 드러나야 한다.
    // (탭 안에 숨겨진 요소가 끝내 표시되지 않는 경우 등)
    setTimeout(() => {
        for (const el of targets) el.classList.add('anim-visible');
    }, 6000);
}

function initApp() {
    window.scrollTo(0, 0);      // 새로고침 시 첫 화면(맨 위)으로
    initAdminParam();           // ?admin/?lab을 1회 반영 (isAdminMode는 순수 read)
    renderPipelineSteps();      // 파이프라인 단계 DOM 렌더링
    setProgressPanelState('empty');
    initDropZone();             // 파일 드롭/선택 영역 (히어로 드롭존)
    initConverterDropArea();    // 변환기 섹션 통합 드롭 영역
    initFormatTabs();           // 포맷 탭 전환 (기본/확장 서비스)
    initFormatCards();          // 포맷 카드 클릭 이벤트
    initOptions();              // 문서 유형·제목·폰트·여백 옵션
    initInputMode();            // 입력 방식 탭(파일 업로드 / 직접 입력)
    initWorkspace({
        openFiles: files => handleFileList(files),
        openPaste: () => setInputMode('paste'),
        hasInput: () => state.queue.length > 0 || state.inputMode === 'paste',
        isConverting: () => state.isConverting,
        collectOptions: collectWorkspaceOptions,
        applyOptions: applyWorkspaceOptions,
        notify: message => showToast(`<strong>${escHtml(message)}</strong>`, { timeout: 5000 }),
        track: (name, data) => track(name, data),
    });
    initComparePage({
        readFile: async file => {
            const ext = getFileExtension(file.name);
            const limit = FORMAT_MAX_MB[ext] || (BINARY_EXTENSIONS.has(ext) ? 50 : 100);
            if (!SUPPORTED_EXTENSIONS.has(ext)) throw new Error('지원하지 않는 형식입니다.');
            if (file.size > limit * 1024 * 1024) throw new Error(`${limit}MB까지 읽을 수 있습니다.`);
            return fileToIR(file, 'plain');
        },
        render: renderComparison,
        safeName: sanitizeBaseName,
        download: triggerDownload,
    });
    initFormPage({
        readFile: async file => {
            const ext = getFileExtension(file.name);
            if (ext === 'hwp') throw new Error('HWP는 한글에서 HWPX로 저장한 뒤 넣어 주세요.');
            if (ext !== 'hwpx') throw new Error('HWPX 양식만 채울 수 있습니다.');
            if (file.size > 50 * 1024 * 1024) throw new Error('50MB까지 읽을 수 있습니다.');
            return new Uint8Array(await file.arrayBuffer());
        },
        readRoster: async file => {
            const ext = getFileExtension(file.name);
            if (!['xlsx', 'xls', 'csv', 'tsv'].includes(ext)) throw new Error('엑셀(XLSX·XLS)이나 CSV 명단을 넣어 주세요.');
            if (file.size > 20 * 1024 * 1024) throw new Error('명단은 20MB까지 읽을 수 있습니다.');
            return await readRows(ext, await file.arrayBuffer());
        },
        validate: bytes => window.validateHwpx(bytes),
        toBlob: ensureHwpxBlob,
        safeName: sanitizeBaseName,
        download: (url, name) => (name.endsWith('.hwpx') ? triggerDownload : triggerFileDownload)(url, name),
    });
    initConvertButton();        // 변환 시작 버튼 + Ctrl/⌘+Enter 단축키
    initKeyboardShortcuts();     // Ctrl/⌘+O 파일 선택 등 공통 단축키
    initScrollBehavior();       // 스크롤 시 헤더 효과
    initMobileMenu();           // 모바일 햄버거 메뉴
    initNavLinks();             // 부드러운 스크롤 네비게이션
    initModals();               // 미리보기·업데이트 내역 모달(지원 환경 탭 포함)
    initHelpDots();             // 설정 라벨의 짧은 도움말 버튼
    initQuickGuide();           // 닫아도 남는 첫 사용 흐름 안내
    initUnsavedWorkGuard();     // 저장하지 않은 작업이 있을 때 닫기 전 확인
    initStylePresets();         // 일반·보고서·공문 빠른 설정
    document.getElementById('preview-before-btn')?.addEventListener('click', event => previewBeforeConvert(event.currentTarget));
    initResetButton();          // 현재 선택 파일과 변환 옵션 초기화
    initTheme();                // 다크/라이트 테마 토글·시스템 동기화
    showFormatHintPlaceholder();// 파일 선택 전 포맷 힌트 영역 안내(빈칸 방지)
    maybeShowOnboardingGuide(); // 첫 방문 1회 기본 사용 안내
    initAdminModeUi();          // 관리자 모드에서만 버전 내역 클릭 허용
    applyBetaBadgeVisibility(); // 베타 배지는 관리자 모드에서만 노출(일반 사용자엔 숨김)
    initQualityPanel();         // 포맷 변환 품질 탭 패널 렌더링
    initScrollAnimations();     // 스크롤 페이드-인 (IntersectionObserver)
    window.__appReady = true;   // 모듈 초기화 완료 — 테스트·디버그용 신호
}
/** 대비표 IR을 지금 고른 글꼴·용지 설정으로 HWPX로 만든다. */
async function renderComparison(ir) {
    const fontName = await resolveOutputFontName(state.docFont);
    const raw = await buildHwpx(ir, fontName, state.fontSize, state.pageMargins, state.paperSize, null, state.orientation, state.lineSpacing, {
        tableStyle: state.tableStyle, pageNumber: state.pageNumber,
    });
    return { blob: ensureHwpxBlob(raw), validation: await window.validateHwpx(raw, state.pageMargins) };
}

function initHelpDots() {
    let tip = document.getElementById('help-popover');
    if (!tip) {
        tip = document.createElement('div');
        tip.id = 'help-popover';
        tip.className = 'help-popover';
        tip.setAttribute('role', 'tooltip');
        tip.hidden = true;
        document.body.appendChild(tip);
    }
    const hideTip = () => {
        tip.hidden = true;
        document.querySelectorAll('.help-dot[aria-describedby="help-popover"]').forEach(btn => {
            btn.removeAttribute('aria-describedby');
            btn.setAttribute('aria-expanded', 'false');
        });
    };
    const showTip = (btn) => {
        const text = btn.dataset.help || btn.getAttribute('title') || btn.getAttribute('aria-label') || '';
        if (!text.trim()) return;
        btn.removeAttribute('title');
        tip.textContent = text;
        tip.hidden = false;
        btn.setAttribute('aria-describedby', 'help-popover');
        btn.setAttribute('aria-expanded', 'true');
        const rect = btn.getBoundingClientRect();
        const gap = 8;
        const maxLeft = window.innerWidth - tip.offsetWidth - 12;
        const left = Math.max(12, Math.min(maxLeft, rect.left + rect.width / 2 - tip.offsetWidth / 2));
        const top = rect.bottom + tip.offsetHeight + gap > window.innerHeight
            ? Math.max(12, rect.top - tip.offsetHeight - gap)
            : rect.bottom + gap;
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    };
    document.querySelectorAll('.help-dot').forEach(btn => {
        btn.setAttribute('aria-haspopup', 'true');
        btn.setAttribute('aria-expanded', 'false');
        btn.addEventListener('mouseenter', () => showTip(btn));
        btn.addEventListener('focus', () => showTip(btn));
        btn.addEventListener('mouseleave', hideTip);
        btn.addEventListener('blur', hideTip);
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showTip(btn);
        });
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hideTip();
    });
    window.addEventListener('scroll', hideTip, { passive: true });
    window.addEventListener('resize', hideTip);
}

function initQuickGuide() {
    const guide = document.getElementById('quick-guide');
    if (!guide) return;
    try {
        guide.hidden = localStorage.getItem(QUICK_GUIDE_HIDDEN_KEY) === '1';
    } catch (e) {
        guide.hidden = false;
    }
    document.getElementById('quick-guide-open')?.addEventListener('click', showOnboardingGuide);
    document.getElementById('quick-guide-hide')?.addEventListener('click', () => {
        guide.hidden = true;
        try {
            localStorage.setItem(QUICK_GUIDE_HIDDEN_KEY, '1');
        } catch (e) {
            // 저장이 막힌 환경에서는 현재 화면에서만 숨깁니다.
        }
    });
}

// ─────────────────────────────────────────────────────────────────────────
// [파이프라인 단계 UI]
// ─────────────────────────────────────────────────────────────────────────

/** PIPELINE_STEPS 배열로 DOM 렌더링 */
function renderPipelineSteps() {
    const container = document.getElementById('pipeline-steps');
    if (!container) return;

    // eslint-disable-next-line no-unsanitized/property -- PIPELINE_STEPS is a hardcoded constant; all fields are static strings
    container.innerHTML = PIPELINE_STEPS.map((step) => `
        <div class="pipeline-step step-pending" id="step-${step.id}">
            <div class="step-dot"></div>
            <div class="step-label">${step.label}</div>
        </div>
    `).join('');
}

/**
 * 특정 파이프라인 단계의 상태 변경
 * @param {string} stepId  - PIPELINE_STEPS의 id 값
 * @param {string} status  - 'pending' | 'active' | 'done' | 'error'
 */
function setStepState(stepId, status) {
    const el = document.getElementById(`step-${stepId}`);
    if (!el) return;
    // 기존 상태 클래스를 모두 제거하고 새 상태 적용
    el.className = `pipeline-step step-${status}`;
}

/** 모든 단계를 초기(pending) 상태로 리셋 */
function resetPipeline() {
    PIPELINE_STEPS.forEach(s => setStepState(s.id, 'pending'));
    setProgress(0);
    setProgressValue(0);
    setStatusText('대기 중');
}


// ─────────────────────────────────────────────────────────────────────────
// [파일 드롭존 + 파일 선택]
// ─────────────────────────────────────────────────────────────────────────

/**
 * 파일 선택 창을 연다. 한 개만 담긴 상태에서는 '바꾸기', 여러 개면 '추가'가 기본이다.
 * 선택을 취소해도 다음 선택에 영향을 주지 않도록 매번 여는 시점에 방식을 정한다.
 */
let _filePickMode = 'add';
function openFilePicker(mode = state.queue.length === 1 ? 'replace' : 'add') {
    _filePickMode = mode;
    document.getElementById('file-input')?.click();
}

function initDropZone() {
    const dropZone  = document.getElementById('drop-zone');
    const fileInput = document.getElementById('file-input');
    if (!dropZone || !fileInput) return;

    // 초기 드롭존 노드 저장 — 문자열 HTML 재주입 없이 안전하게 복원
    _initialDropZoneNodes = Array.from(dropZone.childNodes, node => node.cloneNode(true));

    // 클릭 → 숨겨진 <input type="file"> 트리거
    dropZone.addEventListener('click', (e) => {
        // 버튼에는 바꾸기/추가가 명시돼 있다. 그 밖의 영역은 기본 방식을 따른다.
        openFilePicker(e.target.closest('[data-file-pick]')?.dataset.filePick);
    });

    // <input> 파일 선택 완료 이벤트
    fileInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
            const mode = _filePickMode;
            _filePickMode = 'add';
            handleFileList(e.target.files, mode);
            // 같은 파일을 다시 선택할 수 있도록 value 초기화
            e.target.value = '';
        }
    });

    // 키보드 접근성: role="button" 드롭존에서 Enter/Space → 파일 선택 트리거
    dropZone.addEventListener('keydown', (e) => {
        if (e.target !== dropZone) return;   // 안쪽 버튼은 자기 클릭으로 처리한다
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openFilePicker();
        }
    });

    // 드래그 오버: 시각적 피드백(테두리 강조)
    dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', (e) => {
        // 드롭존 영역 완전 이탈 시만 제거 (자식 요소 이동 시 이탈 방지)
        if (!dropZone.contains(e.relatedTarget)) {
            dropZone.classList.remove('drag-over');
        }
    });

    // 파일·폴더 드롭
    dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove('drag-over');
        handleDropTransfer(e.dataTransfer);
    });

    // 페이지 전체 드롭 방지 (드롭존 외부에 놓으면 브라우저가 파일을 열어버리는 것 방지)
    document.addEventListener('dragover',  (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
        e.preventDefault();
        // 드롭존 영역이 아닌 곳에 드롭해도 처리
        if (e.dataTransfer?.files?.length || e.dataTransfer?.items?.length) {
            handleDropTransfer(e.dataTransfer);
        }
    });
}

/** 폴더를 훑을 때의 안전 한계 — 깊은 트리에서 브라우저가 멈추지 않게 한다. */
const FOLDER_SCAN_LIMITS = Object.freeze({ maxDepth: 8, maxEntries: 2000 });

/**
 * 드롭된 항목을 파일 목록으로 편다.
 *
 * 전환기의 실제 작업 단위는 "파일 하나"가 아니라 "폴더 하나"다. 폴더를
 * 떨어뜨리면 dataTransfer.files는 비어 있으므로 items의 FileSystemEntry를
 * 재귀로 훑어야 한다.
 *
 * 지원하지 않는 확장자는 여기서 조용히 거른다 — 폴더에는 변환 대상이 아닌
 * 파일이 섞여 있는 게 정상이고, 그것 하나하나에 경고를 띄우면 쓸 수 없다.
 * (파일을 직접 고른 경우에는 handleFileList가 개별 안내를 계속 한다.)
 */
async function handleDropTransfer(dataTransfer) {
    const items = Array.from(dataTransfer?.items || []);
    const hasEntryApi = items.some(i => typeof i.webkitGetAsEntry === 'function');

    if (!hasEntryApi) {
        handleFileList(dataTransfer?.files);
        return;
    }

    // getAsEntry는 이벤트 처리 직후에만 유효하므로 먼저 전부 꺼내 둔다.
    const entries = items
        .map(i => (i.kind === 'file' ? i.webkitGetAsEntry() : null))
        .filter(Boolean);

    if (!entries.some(en => en.isDirectory)) {
        handleFileList(dataTransfer.files);
        return;
    }

    setStatusText('폴더를 살펴보는 중...');
    let collected;
    try {
        collected = await collectEntries(entries);
    } catch (err) {
        console.error('[폴더 읽기]', err);
        showToast('<strong>폴더를 읽지 못했습니다</strong> <span>파일을 직접 선택해 주세요.</span>', { timeout: 5000 });
        setStatusText('대기 중');
        return;
    }
    setStatusText('대기 중');

    const supported = collected.files.filter(f => SUPPORTED_EXTENSIONS.has(getFileExtension(f.name)));
    if (!supported.length) {
        showToast(
            `<strong>변환할 파일이 없습니다</strong> <span>폴더에서 ${escHtml(String(collected.files.length))}개를 찾았지만 지원하는 형식이 없습니다.</span>`,
            { timeout: 6000 }
        );
        return;
    }

    const skipped = collected.files.length - supported.length;
    const notes = [];
    if (skipped > 0) notes.push(`지원하지 않는 ${skipped}개 제외`);
    if (collected.truncated) notes.push('항목이 많아 일부만 읽음');
    if (notes.length) {
        showToast(
            `<strong>폴더에서 ${escHtml(String(supported.length))}개를 담았습니다</strong> <span>${escHtml(notes.join(' · '))}</span>`,
            { timeout: 6000 }
        );
    }

    handleFileList(supported);
}

/** FileSystemEntry 트리를 넓이 우선으로 훑어 파일을 모은다. */
async function collectEntries(rootEntries) {
    const files = [];
    let truncated = false;
    let queue = rootEntries.map(entry => ({ entry, depth: 0 }));

    while (queue.length) {
        if (files.length >= FOLDER_SCAN_LIMITS.maxEntries) { truncated = true; break; }
        const { entry, depth } = queue.shift();

        if (entry.isFile) {
            const file = await new Promise(resolve => entry.file(resolve, () => resolve(null)));
            if (file) files.push(file);
            continue;
        }

        if (entry.isDirectory) {
            if (depth >= FOLDER_SCAN_LIMITS.maxDepth) { truncated = true; continue; }
            const children = await readDirectory(entry);
            queue = queue.concat(children.map(c => ({ entry: c, depth: depth + 1 })));
        }
    }

    return { files, truncated };
}

/**
 * 디렉터리의 항목을 전부 읽는다.
 * readEntries()는 한 번에 일부만 돌려주므로 빈 배열이 올 때까지 반복해야 한다.
 * 한 번만 부르면 항목이 100개 넘는 폴더에서 조용히 잘린다.
 */
function readDirectory(dirEntry) {
    return new Promise((resolve) => {
        const reader = dirEntry.createReader();
        const all = [];
        const readBatch = () => {
            reader.readEntries(
                (batch) => {
                    if (!batch.length) { resolve(all); return; }
                    all.push(...batch);
                    readBatch();
                },
                () => resolve(all),
            );
        };
        readBatch();
    });
}

// 전환기의 실제 작업 단위는 폴더 하나다. 20개로는 폴더를 담지 못한다.
// 변환 루프가 파일마다 await로 이벤트 루프에 양보하므로 개수를 늘려도
// UI가 멈추지 않는다. 대신 총 용량으로 메모리를 지킨다 — 결과 Blob을
// 전부 들고 있기 때문이다.
const MAX_BATCH_FILES = 100;
const MAX_BATCH_TOTAL_MB = 200;

/**
 * 파일 입력/드롭 진입점 — 선택된 파일들을 검증해 변환 큐에 추가한다.
 * 단일 파일이면 큐 길이 1로, 기존 단일 변환 흐름과 동일하게 동작한다.
 */
function handleFileList(fileList, mode = 'add') {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (state.isConverting) {
        showToast('<strong>변환이 진행 중입니다</strong> <span>완료 후 파일을 추가해 주세요.</span>', { timeout: 4000 });
        return;
    }
    // 직접 입력 모드에서 파일이 들어오면 업로드 모드로 자동 전환
    if (state.inputMode === 'paste') setInputMode('upload');
    addFilesToQueue(files, mode);
}

/** 확장자/크기를 파일별 검증해 통과분만 큐에 적재 */
function addFilesToQueue(files, mode = 'add') {
    const skipped = [];
    const accepted = [];

    for (const file of files) {
        const ext = getFileExtension(file.name);
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
            skipped.push(`${file.name} (미지원 형식)`);
            continue;
        }
        const MAX_MB = FORMAT_MAX_MB[ext] || (BINARY_EXTENSIONS.has(ext) ? 50 : 100);
        if (file.size > MAX_MB * 1024 * 1024) {
            skipped.push(`${file.name} (${MAX_MB}MB 초과)`);
            continue;
        }
        if (file.size === 0) {
            skipped.push(`${file.name} (내용이 없는 빈 파일)`);
            continue;
        }
        accepted.push({ file, ext });
    }

    // 바꾸기는 쓸 수 있는 새 파일이 있을 때만 기존 파일을 비운다.
    if (mode === 'replace' && accepted.length) {
        revokeAllQueueUrls();
        state.queue = [];
    }

    // 최대 개수 제한 (이미 큐에 있는 항목 포함)
    let overflow = 0;
    const room = MAX_BATCH_FILES - state.queue.length;
    let toAdd = accepted;
    if (accepted.length > room) {
        overflow = accepted.length - Math.max(0, room);
        toAdd = accepted.slice(0, Math.max(0, room));
    }

    // 총 용량 제한 — 결과 Blob을 전부 메모리에 들고 있으므로 개수만으로는
    // 부족하다. 큰 파일 몇 개가 탭을 죽이는 것을 막는다.
    const MAX_TOTAL_BYTES = MAX_BATCH_TOTAL_MB * 1024 * 1024;
    let running = state.queue.reduce((n, q) => n + (q.file?.size || 0), 0);
    let sizeOverflow = 0;
    const withinSize = [];
    for (const item of toAdd) {
        if (running + item.file.size > MAX_TOTAL_BYTES && withinSize.length) {
            sizeOverflow++;
            continue;
        }
        running += item.file.size;
        withinSize.push(item);
    }
    toAdd = withinSize;

    for (const { file, ext } of toAdd) {
        state.queue.push({
            id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            file, ext,
            status: 'pending',   // pending | converting | done | warn | error
            blob: null, url: null, fileName: null, validation: null, error: null,
            previewIr: null, previewIrSignature: '', previewIrStatus: 'idle', previewIrError: null,
            rawIr: null, rawIrSignature: '', analysisPromise: null, analysisPromiseSignature: '',
        });
    }

    // 제외 안내(토스트)
    const notes = [];
    if (skipped.length) {
        const preview = skipped.slice(0, 3).join(' · ');
        notes.push(`${preview}${skipped.length > 3 ? ` 외 ${skipped.length - 3}개` : ''}`);
    }
    if (overflow)       notes.push(`최대 ${MAX_BATCH_FILES}개 초과로 ${overflow}개 제외`);
    if (sizeOverflow)   notes.push(`총 ${MAX_BATCH_TOTAL_MB}MB 초과로 ${sizeOverflow}개 제외`);
    if (notes.length) {
        showToast(`<strong>일부 파일을 제외했습니다</strong> <span>${escHtml(notes.join(' · '))}</span>`, { timeout: 6000 });
    }

    if (!state.queue.length) {
        if (!notes.length) {
            showToast(`<strong>지원하지 않는 파일 형식입니다</strong> <span>${escHtml(SUPPORTED_FORMAT_LABEL)} 파일을 선택해 주세요.</span>`, { timeout: 6000 });
        }
        clearSelectedFile();
        return;
    }

    onQueueChanged({ scroll: true });
}

/** 큐에서 항목 제거 (변환 시작 전 사용자 ✕) */
function removeQueueItem(id) {
    if (state.isConverting) return;
    const idx = state.queue.findIndex(q => q.id === id);
    if (idx === -1) return;
    const [removed] = state.queue.splice(idx, 1);
    if (removed?.url) URL.revokeObjectURL(removed.url);
    if (!state.queue.length) { clearSelectedFile(); return; }
    onQueueChanged({ scroll: false });
}

/**
 * 큐 변경 후 UI 일괄 동기화.
 * 길이 1 → 기존 단일 파일 UI / 길이 2+ → 배치 목록 UI
 */
function onQueueChanged({ scroll = false } = {}) {
    state.analysisGeneration++;
    const n = state.queue.length;
    state.file = n ? state.queue[0].file : null;   // 단일 참조 호환
    state.ir = null;
    state.hwpxBlob = null;
    revokeAllQueueUrls();
    hideResult();
    resetPipeline();
    setProgressPanelState(n ? 'ready' : 'empty');
    updateConvertButton(n > 0);

    if (n === 1) {
        const { file, ext } = state.queue[0];
        updateDropZoneUI(file, ext);
        updateFormatBadge(ext);
        updateFormatExpectation(ext);
        setCustomTitleEnabled(true);
    } else {
        updateDropZoneMulti(n);
        setCustomTitleEnabled(false);
    }

    renderQueueList();
    updateTitlePlaceholder();
    scheduleSelectedFileIrAnalysis();
    workspaceQueueChanged(n);

    if (scroll) {
        document.getElementById('converter')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

/** 배치(2개 이상)일 때 드롭존/배지/힌트를 '여러 개 선택됨' 상태로 */
function updateDropZoneMulti(n) {
    const dz = document.getElementById('drop-zone');
    if (dz) {
        // eslint-disable-next-line no-unsanitized/property -- n is a numeric count, no user string interpolated
        dz.innerHTML = `
            <div class="file-selected-info">
                <span class="file-emoji">📚</span>
                <div class="file-meta">
                    <strong class="file-name">${n}개 파일 선택됨</strong>
                    <span class="file-size">배치 변환 — 각 파일을 개별 HWPX로 변환합니다</span>
                </div>
                <button type="button" class="file-change" data-file-pick="add">파일 추가</button>
            </div>
        `;
    }
    const cda      = document.getElementById('converter-drop-area');
    const cdaLabel = document.getElementById('cda-label');
    if (cda)      cda.classList.add('has-file');
    if (cdaLabel) cdaLabel.textContent = `${n}개 파일 선택됨 — 파일 추가`;

    const badge = document.getElementById('detected-format');
    if (badge) { badge.textContent = `${n}개`; badge.style.display = 'inline-block'; }
    updateConverterBeta('__batch__');

    // 여러 포맷이 섞일 수 있으므로 포맷 힌트는 일반 배치 안내로
    const hint = document.getElementById('format-hint');
    if (hint) {
        // eslint-disable-next-line no-unsanitized/property -- n is a numeric count, no user string interpolated
        hint.innerHTML = `
            <div class="format-hint-head">
                <strong>${n}개 파일 배치 변환</strong>
                <span>개별 HWPX + ZIP</span>
            </div>
            <div class="format-hint-body">
                <span><b>공통 적용</b> 변환 문서 기본 설정(글꼴·크기·용지·방향)이 모든 파일에 적용됩니다</span>
                <span><b>제목</b> 파일별 제목 기준 규칙으로 자동 생성됩니다</span>
                <span class="format-hint-settings"><b>기본 설정</b> 글꼴, 용지, 방향은 아래 기본 설정에서 바로 바꿀 수 있습니다</span>
            </div>
        `;
        hint.style.display = 'block';
    }
}

/** 선택한 파일 목록(배치) 렌더 — 2개 이상일 때만 표시 */
/** 큐 상태 → 칸반 컬럼 키. done/warn은 "완료" 컬럼에 함께 묶고 배지로만 구분한다. */
function queueColumnKey(status) {
    return status === 'warn' ? 'done' : status;
}

const QUEUE_COLUMNS = [
    { key: 'pending',    label: '대기' },
    { key: 'converting', label: '변환 중' },
    { key: 'done',       label: '완료' },
    { key: 'error',      label: '실패' },
];

function renderQueueCard(item, canEdit) {
    return `
        <li class="file-queue-item is-${item.status}" data-id="${item.id}">
            <div class="fq-row">
                ${getFormatIconHtml(item.ext, 'fq-fmt-icon')}
                <span class="fq-name" title="${escHtml(item.file.name)}">${escHtml(item.file.name)}</span>
                ${canEdit ? `<button type="button" class="fq-remove" data-id="${item.id}" aria-label="${escHtml(item.file.name)} 제거">✕</button>` : ''}
            </div>
            <div class="fq-row">
                <span class="fq-size">${formatBytes(item.file.size)}</span>
                <span class="fq-status">${queueStatusLabel(item)}</span>
            </div>
        </li>
    `;
}

/**
 * 배치 큐를 칸반 보드로 그린다(대기/변환 중/완료/실패 4개 컬럼).
 * 실제 변환 진행에 따라 item.status가 바뀔 때마다 이 함수가 다시 호출되므로,
 * 카드는 사람이 손으로 옮기는 게 아니라 실제 파이프라인 진행에 맞춰 컬럼을 이동한다.
 */
function renderQueueList() {
    const box = document.getElementById('file-queue');
    if (!box) return;
    if (state.queue.length < 2) {
        box.hidden = true;
        box.innerHTML = '';
        return;
    }
    box.hidden = false;
    const canEdit = !state.isConverting;
    const columns = QUEUE_COLUMNS.map(col => ({
        ...col,
        items: state.queue.filter(item => queueColumnKey(item.status) === col.key),
    }));
    // eslint-disable-next-line no-unsanitized/property -- escHtml() applied to all user strings (file.name); queue.length/canEdit/column labels are not user strings
    box.innerHTML = `
        <div class="file-queue-head">
            <strong>선택한 파일 ${state.queue.length}개</strong>
            ${canEdit ? '<button type="button" class="file-queue-clear" id="queue-clear-btn">모두 비우기</button>' : ''}
        </div>
        <div class="file-queue-board">
            ${columns.map(col => `
                <div class="fq-column" data-status="${col.key}">
                    <div class="fq-column-head">
                        <span>${col.label}</span>
                        <span class="fq-column-count">${col.items.length}</span>
                    </div>
                    <ul class="fq-column-list">
                        ${col.items.map(item => renderQueueCard(item, canEdit)).join('')
                            || '<li class="fq-column-empty">없음</li>'}
                    </ul>
                </div>
            `).join('')}
        </div>
    `;
    if (canEdit) {
        box.querySelector('#queue-clear-btn')?.addEventListener('click', () => { if (!state.isConverting) clearSelectedFile(); });
        box.querySelectorAll('.fq-remove').forEach(btn => {
            btn.addEventListener('click', () => removeQueueItem(btn.dataset.id));
        });
    }
}

function queueStatusLabel(item) {
    switch (item.status) {
        case 'converting': return '<span class="fq-badge fq-badge--run">변환 중…</span>';
        case 'done':       return '<span class="fq-badge fq-badge--ok">완료</span>';
        case 'warn':       return '<span class="fq-badge fq-badge--warn">경고</span>';
        case 'error':      return '<span class="fq-badge fq-badge--err">실패</span>';
        default:           return '<span class="fq-badge fq-badge--wait">대기</span>';
    }
}

/** 배치일 때 문서 제목 입력 비활성화(파일별 자동 제목 사용) */
function setCustomTitleEnabled(enabled) {
    const titleEl = document.getElementById('doc-title');
    if (titleEl) {
        titleEl.disabled = !enabled;
        titleEl.title = enabled ? '' : '여러 파일을 변환할 때는 파일별 제목 기준 규칙이 적용됩니다';
    }
    const help = document.querySelector('.title-help');
    if (help) {
        // eslint-disable-next-line no-unsanitized/property -- static conditional string, no user input
        help.innerHTML = enabled
            ? '직접 입력한 제목은 단일 파일 변환에만 적용됩니다.'
            : '여러 파일은 <b>제목 기준 규칙</b>으로 파일마다 제목을 자동 생성합니다.';
    }
    updateTitleInputVisibility();
}

function clearSelectedFile() {
    state.analysisGeneration++;
    window.clearTimeout(selectedIrAnalysisTimer);
    state.queue = [];
    state.file = null;
    state.ir = null;
    state.hwpxBlob = null;
    revokeAllQueueUrls();
    hideResult();
    resetPipeline();
    setProgressPanelState('empty');
    updateConvertButton(false);
    renderQueueList();           // #file-queue 숨김/비움
    setCustomTitleEnabled(true); // 제목 입력 재활성

    const badge = document.getElementById('detected-format');
    if (badge) {
        badge.textContent = '';
        badge.style.display = 'none';
    }
    updateConverterBeta(null);
    resetIrPreview();

    const dz = document.getElementById('drop-zone');
    if (dz && _initialDropZoneNodes) {
        dz.replaceChildren(..._initialDropZoneNodes.map(node => node.cloneNode(true)));
    }

    const cda = document.getElementById('converter-drop-area');
    const cdaLabel = document.getElementById('cda-label');
    if (cda) cda.classList.remove('has-file');
    if (cdaLabel) cdaLabel.textContent = '여기에 놓거나 클릭해 선택';

    showFormatHintPlaceholder();   // 파일 전: 빈칸 대신 안내 placeholder로 레이아웃 유지

    const titleInput = document.getElementById('doc-title');
    if (titleInput) {
        titleInput.value = '';
        updateTitleInputVisibility();
    }

    const fileInput = document.getElementById('file-input');
    if (fileInput) fileInput.value = '';
    workspaceReset();
}

/** 드롭존 내부 UI를 파일 선택 상태로 업데이트 */
function updateDropZoneUI(file, ext) {
    const dz = document.getElementById('drop-zone');
    if (dz) {
        // eslint-disable-next-line no-unsanitized/property -- escHtml applied; getFormatIconHtml uses escHtml internally; formatBytes returns a number string
        dz.innerHTML = `
            <div class="file-selected-info">
                ${getFormatIconHtml(ext, 'file-fmt-icon')}
                <div class="file-meta">
                    <strong class="file-name">${escHtml(file.name)}</strong>
                    <span class="file-size">${formatBytes(file.size)}</span>
                </div>
                <div class="file-change-group">
                    <button type="button" class="file-change" data-file-pick="replace">다른 파일로 바꾸기</button>
                    <button type="button" class="file-change" data-file-pick="add">파일 추가</button>
                </div>
            </div>
        `;
    }

    // 변환기 섹션 통합 드롭 영역도 선택된 파일 반영
    const cda      = document.getElementById('converter-drop-area');
    const cdaLabel = document.getElementById('cda-label');
    if (cda)      cda.classList.add('has-file');
    if (cdaLabel) cdaLabel.textContent = `${file.name}  (${formatBytes(file.size)}) — 다른 파일로 바꾸기`;
}

/** 감지된 포맷 배지 업데이트 */
function updateFormatBadge(ext) {
    const badge = document.getElementById('detected-format');
    if (!badge) return;
    badge.textContent   = ext.toUpperCase();
    badge.style.display = 'inline-block';
    updateConverterBeta(ext);
}

// 베타 품질 입력 포맷 — 변환 화면 파일별 베타 마커 판별용
const BETA_EXTS = new Set(['html', 'htm', 'xlsx', 'xls', 'csv', 'hwp']);

/** 고급 진단 IR 미리보기를 초기 상태(placeholder + 접힘)로 되돌린다. */
function resetIrPreview() {
    const content = document.getElementById('ir-content');
    if (content) content.textContent = '파일을 업로드하면 중간 표현(IR)이 여기에 표시됩니다.';
    const preview = document.getElementById('ir-preview');
    if (preview) preview.hidden = true;
    const toggle = document.getElementById('ir-toggle');
    if (toggle) {
        toggle.textContent = '▶ 고급 진단: IR 미리보기';
        toggle.setAttribute('aria-expanded', 'false');
    }
}

function updateConverterBeta() {}

/** 정적 베타 배지(.badge-beta)는 관리자 모드에서만 노출. 마스터 토글은 reload하므로 init에서 1회 반영하면 충분. */
function applyBetaBadgeVisibility() {
    const admin = isAdminMode();
    document.querySelectorAll('.badge-beta').forEach(el => { el.hidden = !admin; });
    document.documentElement.classList.toggle('admin-mode', admin);
}

function qualityText(stars = '') {
    const count = (String(stars).match(/★/g) || []).length;
    if (count >= 3) return '보존도 높음';
    if (count === 2) return '보존도 보통';
    return '텍스트 중심 변환';
}

function getFormatInfoForExt(ext) {
    const aliases = {
        markdown: 'md',
        htm: 'html',
        xls: 'xlsx',
        hwpx: 'hwp',
    };
    return FORMAT_INFO[ext] || FORMAT_INFO[aliases[ext]] || null;
}

/** 파일 선택 전 포맷 힌트 영역에 안내 placeholder를 채워 레이아웃을 안정시킨다 */
function showFormatHintPlaceholder() {
    const hint = document.getElementById('format-hint');
    if (!hint) return;
    hint.innerHTML = '<div class="format-hint-empty">파일을 선택하면 형식과 보존 정보가 여기에 표시됩니다.</div>';
    hint.style.display = 'block';
}

function updateFormatExpectation(ext, waiting = false) {
    const hint = document.getElementById('format-hint');
    if (!hint || !ext) return;
    const info = getFormatInfoForExt(ext) || { name: ext.toUpperCase(), quality: '★☆☆' };

    // 포맷별 칩 데이터 (짧은 레이블)
    const FORMAT_CHIPS = {
        md:       { ok: ['제목·문단·목록', '표·코드·링크', '이미지·각주'],  warn: ['접근 차단 이미지', '복잡한 HTML'] },
        markdown: { ok: ['제목·문단·목록', '표·코드·링크', '이미지·각주'],  warn: ['접근 차단 이미지', '복잡한 HTML'] },
        html:     { ok: ['제목·문단·목록', '병합 표·인라인 서식', '그림'],   warn: ['CSS 레이아웃', '접근 차단 그림·SVG'] },
        htm:      { ok: ['제목·문단·목록', '병합 표·인라인 서식', '그림'],   warn: ['CSS 레이아웃', '접근 차단 그림·SVG'] },
        docx:     { ok: ['OOXML 감사·안전 복구', '구역별 용지·다단·표 격자'], warn: ['글상자 위치·테두리, 스마트아트 모양', 'Word와 한컴의 페이지 나눔 차이'] },
        pptx:     { ok: ['슬라이드 순서의 글·목록', '굵게·글자색·링크', '표와 칸 색·그림·차트·발표자 노트'],  warn: ['슬라이드 배치·디자인·밝은 글자색', '스마트아트 모양, 끼워 넣은 개체의 편집'] },
        odt:      { ok: ['제목·번호·목록·서식', '병합 표·그림·각주', '용지·머리글·쪽 번호'], warn: ['글상자·도형의 위치, 주석', '차트 편집'] },
        rtf:      { ok: ['제목·목록·서식·수식', '병합 표·그림·각주', '용지·머리글·쪽 번호'], warn: ['글상자·도형의 위치', '글꼴·숨긴 글'] },
        txt:      { ok: ['전체 텍스트', '문단·줄바꿈'],                       warn: ['제목·표·서식 없음'] },
        text:     { ok: ['전체 텍스트', '문단·줄바꿈'],                       warn: ['제목·표·서식 없음'] },
        csv:      { ok: ['표 행/열·머리글'],                                  warn: ['수식·색상·차트·이미지'] },
        xlsx:     { ok: ['보이는 시트 모두', '표·병합·칸 색·글자 서식', '차트·그림'],   warn: ['수식·테두리·도형'] },
        xls:      { ok: ['보이는 시트 모두', '표·병합·칸 색·열 너비'],               warn: ['글자 서식·테두리·차트·이미지'] },
        json:     { ok: ['객체·배열·키-값 표'],                               warn: ['레이아웃·타입 의미·들여쓰기'] },
        ipynb:    { ok: ['마크다운 셀', '코드 셀·텍스트 출력'],               warn: ['차트 위젯', '일부 복잡한 수식'] },
        epub:     { ok: ['장 순서대로 글·제목·목록', '표·그림·각주'],        warn: ['글꼴·배치(CSS)', '잠긴 책(DRM)'] },
        hwp:      { ok: ['표·병합·그림', '글꼴·자간·번호·각주'],                    warn: ['글상자 위치·차트', '그러데이션 바탕'] },
        hwpx:     { ok: ['표·병합·그림·차트', '원본 HWPX 직접 사용 권장'],       warn: ['글상자 위치·동영상', '그러데이션 바탕'] },
    };
    const chipData = FORMAT_CHIPS[ext] || { ok: ['텍스트 중심'], warn: ['복잡한 서식·이미지'] };

    // 품질 배지
    const starCount = (String(info.quality || '').match(/★/g) || []).length;
    const qualityLabel = starCount >= 3 ? '보존도 높음' : starCount === 2 ? '보존도 보통' : '텍스트 중심 변환';
    const qualityClass = starCount >= 3 ? 'fh-quality--high' : starCount === 2 ? 'fh-quality--mid' : 'fh-quality--low';

    // 아이콘 (SVG 파일 또는 텍스트 배지)
    const iconHtml = info.svgIcon
        ? `<img src="${escHtml(info.svgIcon)}" class="format-hint-fmt-icon" alt="" loading="lazy">`
        : `<span class="format-hint-fmt-badge">${escHtml((ext || 'FILE').toUpperCase().slice(0, 4))}</span>`;

    const formatName = waiting ? `.${ext.toUpperCase()} 파일을 업로드하세요` : `${info.name} 감지`;
    const okChips = chipData.ok.length > 0
        ? `<div class="fhc-row">${chipData.ok.map(t => `<span class="fhc fhc--ok">${escHtml(t)}</span>`).join('')}</div>`
        : '';
    const warnChips = chipData.warn.length > 0
        ? `<div class="fhc-row">${chipData.warn.map(t => `<span class="fhc fhc--warn">${escHtml(t)}</span>`).join('')}</div>`
        : '';

    // eslint-disable-next-line no-unsanitized/property -- all user strings wrapped in escHtml()
    hint.innerHTML = `
        <div class="format-hint-card">
            <div class="format-hint-row">
                <div class="format-hint-icon-wrap">${iconHtml}</div>
                <div class="format-hint-right">
                    <div class="format-hint-name-row">
                        <strong class="format-hint-name">${escHtml(formatName)}</strong>
                        <span class="fh-quality-badge ${escHtml(qualityClass)}">${escHtml(qualityLabel)}</span>
                    </div>
                    <div class="format-hint-chips">${okChips}${warnChips}</div>
                </div>
            </div>
        </div>
        ${waiting ? '' : '<p class="format-hint-setting-note">기본 설정: 글꼴, 용지, 방향은 아래에서 변경할 수 있습니다.</p>'}
    `;
    hint.style.display = 'block';
}

function getFileExtension(fileName) {
    const parts = String(fileName || '').split('.');
    return parts.length > 1 ? parts.pop().toLowerCase().trim() : '';
}

function fileBaseName(file) {
    return (file?.name || '').replace(/\.[^.]+$/, '').trim();
}

function normalizeTitleCandidate(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function isGenericTitleCandidate(text) {
    const compact = normalizeTitleCandidate(text).toLowerCase().replace(/[\s:：\-–—_()[\]{}]+/g, '');
    return [
        '문서구성', '목차', '차례', '개요', '본문', '내용', '소개', '서론',
        'tableofcontents', 'contents', 'outline', 'overview', 'introduction'
    ].includes(compact);
}

function restoreTitleToBodyIfNeeded(ir, titleText, finalTitle) {
    const text = normalizeTitleCandidate(titleText);
    if (!text || text === normalizeTitleCandidate(finalTitle)) return;
    if (!Array.isArray(ir.blocks)) ir.blocks = [];
    const alreadyInBody = ir.blocks.some(block => blockTitleText(block) === text);
    if (!alreadyInBody) ir.blocks.unshift({ type: 'heading', level: 1, text, ...(titleScriptRuns(ir) ? { runs: ir.titleRuns } : {}) });
}

function blockTitleText(block) {
    if (!block) return '';
    if (typeof block.text === 'string') return normalizeTitleCandidate(block.text);
    if (Array.isArray(block.runs)) {
        return normalizeTitleCandidate(block.runs.map(run => run?.text || '').join(''));
    }
    return '';
}

function findFirstDocumentTitleCandidate(ir) {
    const blocks = Array.isArray(ir.blocks) ? ir.blocks : [];
    for (const block of blocks) {
        if (!['heading', 'para'].includes(block?.type)) continue;
        const text = blockTitleText(block);
        if (!text || isGenericTitleCandidate(text)) continue;
        return { block, text };
    }
    return null;
}

function applyDocumentTitlePolicy(ir, file, customTitle, titleSource, titleBodyPolicy = 'remove') {
    const fallback = fileBaseName(file);
    const ext = getFileExtension(file?.name || '');
    const parsedTitle = normalizeTitleCandidate(ir.title);
    const direct = normalizeTitleCandidate(customTitle);
    // 한글 문서는 원본 본문이 기준이다. 제목 줄을 옮기거나 빼지 않는다.
    const keepFirstTitleInBody = titleBodyPolicy === 'keep' || HWP_EXTENSIONS.has(ext);
    const firstTitle = findFirstDocumentTitleCandidate(ir);
    const removeFirstHeadingFromBody = (titleText) => {
        if (keepFirstTitleInBody || !Array.isArray(ir.blocks)) return;
        const target = normalizeTitleCandidate(titleText);
        const idx = ir.blocks.findIndex(block =>
            block?.type === 'heading' && blockTitleText(block) === target);
        if (idx >= 0) promoteHeading(ir, { text: ir.title, runs: ir.blocks.splice(idx, 1)[0].runs });
    };
    if (direct) {
        restoreTitleToBodyIfNeeded(ir, parsedTitle, direct);
        ir.title = direct;
        return;
    }

    if (titleSource === 'filename') {
        restoreTitleToBodyIfNeeded(ir, parsedTitle, fallback);
        ir.title = fallback;
        return;
    }

    if (parsedTitle && !isGenericTitleCandidate(parsedTitle)) {
        ir.title = parsedTitle;
        removeFirstHeadingFromBody(parsedTitle);
        return;
    }

    if (firstTitle) {
        promoteHeading(ir, { text: firstTitle.text, runs: firstTitle.block.runs });
        removeFirstHeadingFromBody(firstTitle.text);
        return;
    }

    if (parsedTitle && !isGenericTitleCandidate(parsedTitle)) {
        ir.title = parsedTitle;
        return;
    }

    ir.title = fallback;
}

function cloneIrForBuild(ir) {
    if (!ir) return ir;
    if (typeof structuredClone === 'function') return structuredClone(ir);
    return JSON.parse(JSON.stringify(ir));
}

function irPolicySignature(file) {
    return [
        file?.name || '',
        file?.size || 0,
        file?.lastModified || 0,
        state.docType,
        state.titleSource,
        state.titleBodyPolicy,
        state.titleSource === 'custom' ? state.customTitle : '',
    ].join('|');
}

/** 사용자가 글자 인식을 고른 파일. 고르지 않으면 하지 않는다. */
const ocrFiles = new WeakSet();

function irParseSignature(file) {
    return [file?.name || '', file?.size || 0, file?.lastModified || 0, state.docType, ocrFiles.has(file) ? 'ocr' : ''].join('|');
}

function applyCurrentTitlePolicy(ir, file) {
    const customTitle = state.queue.length === 1 && state.titleSource === 'custom' ? state.customTitle : '';
    applyDocumentTitlePolicy(ir, file, customTitle, state.titleSource, state.titleBodyPolicy);
    return ir;
}

let selectedIrAnalysisTimer = null;

function scheduleSelectedFileIrAnalysis() {
    state.analysisGeneration++;
    window.clearTimeout(selectedIrAnalysisTimer);
    selectedIrAnalysisTimer = window.setTimeout(analyzeSelectedFileIr, 180);
}

async function getParsedIrForItem(item) {
    const signature = irParseSignature(item.file);
    if (item.rawIr && item.rawIrSignature === signature) return cloneIrForBuild(item.rawIr);
    if (item.analysisPromise && item.analysisPromiseSignature === signature) {
        return cloneIrForBuild(await item.analysisPromise);
    }

    const docType = state.docType;
    const promise = fileToIR(item.file, docType, ocrFiles.has(item.file)
        ? { ocr: true, onProgress: message => setStatusText(message) }
        : {});
    item.analysisPromise = promise;
    item.analysisPromiseSignature = signature;
    try {
        const ir = await promise;
        // 큐에서 제거됐거나 분석 조건이 바뀐 결과는 캐시에 넣지 않는다.
        if (state.queue.includes(item) && irParseSignature(item.file) === signature) {
            item.rawIr = cloneIrForBuild(ir);
            item.rawIrSignature = signature;
        }
        return cloneIrForBuild(ir);
    } finally {
        if (item.analysisPromise === promise) {
            item.analysisPromise = null;
            item.analysisPromiseSignature = '';
        }
    }
}

function isCurrentSingleAnalysis(item, generation, signature) {
    return state.inputMode === 'upload'
        && state.queue.length === 1
        && state.queue[0] === item
        && state.analysisGeneration === generation
        && irPolicySignature(item.file) === signature;
}

async function analyzeSelectedFileIr() {
    if (state.isConverting || state.inputMode !== 'upload' || state.queue.length !== 1) return null;
    const item = state.queue[0];
    if (!item?.file) return null;
    const generation = state.analysisGeneration;
    const signature = irPolicySignature(item.file);
    if (item.previewIr && item.previewIrSignature === signature) {
        state.ir = cloneIrForBuild(item.previewIr);
        updateIrPreview(state.ir);
        return state.ir;
    }
    item.previewIrStatus = 'loading';
    item.previewIrError = null;
    updateIrPreview(null, `${item.file.name} 분석 중입니다...`);
    try {
        const ir = await getParsedIrForItem(item);
        if (!isCurrentSingleAnalysis(item, generation, signature)) return null;
        applyCurrentTitlePolicy(ir, item.file);
        item.previewIr = ir;
        item.previewIrSignature = signature;
        item.previewIrStatus = 'ready';
        state.ir = cloneIrForBuild(ir);
        updateIrPreview(state.ir);
        return state.ir;
    } catch (err) {
        if (!isCurrentSingleAnalysis(item, generation, signature)) return null;
        item.previewIrStatus = 'error';
        item.previewIrError = err;
        updateIrPreview(null, `IR 분석 실패: ${err.message || err}`);
        return null;
    }
}

async function getPreparedIrForFile(file) {
    const item = state.queue.find(q => q.file === file);
    const signature = irPolicySignature(file);
    if (item?.previewIr && item.previewIrSignature === signature) {
        return cloneIrForBuild(item.previewIr);
    }
    const ir = item ? await getParsedIrForItem(item) : await fileToIR(file, state.docType);
    applyCurrentTitlePolicy(ir, file);
    if (item) {
        item.previewIr = cloneIrForBuild(ir);
        item.previewIrSignature = signature;
        item.previewIrStatus = 'ready';
        item.previewIrError = null;
    }
    return ir;
}


// ─────────────────────────────────────────────────────────────────────────
// [포맷 탭 전환]
//   기본 서비스 / 확장 서비스 탭 클릭 시 해당 패널 표시
// ─────────────────────────────────────────────────────────────────────────
function initFormatTabs() {
    const tabs = document.querySelectorAll('.format-tab');
    tabs.forEach((tab, index) => {
        tab.addEventListener('click', () => {
            const scope = tab.closest('.service-info') || document;
            const wasActive = tab.classList.contains('active');
            // 모든 탭 비활성화 후 클릭된 탭만 활성화
            scope.querySelectorAll('.format-tab').forEach(t => {
                t.classList.remove('active');
                t.setAttribute('aria-selected', 'false');
            });

            // 연결된 패널 표시 (data-target 속성으로 매핑)
            const targetId = tab.dataset.target;
            scope.querySelectorAll('.format-panel').forEach(panel => {
                panel.classList.remove('active');
            });
            if (wasActive) return;
            tab.classList.add('active');
            tab.setAttribute('aria-selected', 'true');
            scope.querySelector(`#${targetId}`)?.classList.add('active');
        });
        tab.addEventListener('keydown', (e) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
            const scopeTabs = Array.from((tab.closest('.service-info') || document).querySelectorAll('.format-tab'));
            const current = scopeTabs.indexOf(tab);
            let next = current;
            if (e.key === 'ArrowRight') next = (current + 1) % scopeTabs.length;
            if (e.key === 'ArrowLeft') next = (current - 1 + scopeTabs.length) % scopeTabs.length;
            if (e.key === 'Home') next = 0;
            if (e.key === 'End') next = scopeTabs.length - 1;
            e.preventDefault();
            scopeTabs[next].focus();
            scopeTabs[next].click();
        });
    });
}

// ─────────────────────────────────────────────────────────────────────────
// [포맷 상세 데이터]  카드 팝업에 표시할 포맷별 변환 정보
// ─────────────────────────────────────────────────────────────────────────

// HWP → HWPX 일괄 변환 공식 도구 (한컴 HwpxConverter)
const HWPX_CONVERTER_DOWNLOAD_URL = 'https://www.hancom.com/support/downloadCenter/download';

/** 공문 구성요소 표시 이름 — gov-doc.js의 role 값과 짝이다. */
const GOV_ELEMENT_LABELS = Object.freeze({
    recipient: '수신',
    via: '경유',
    subject: '제목',
    sender: '발신명의',
    issued: '시행',
    received: '접수',
    disclosure: '공개 구분',
});

const FORMAT_INFO = {
    pdf: {
        icon: '📕', svgIcon: 'icons/brand/adobeacrobatreader.svg', name: 'PDF 문서',
        quality: '★★☆', available: true, badge: '베타',
        desc: 'PDF는 글자를 어느 좌표에 그릴지만 담는 레이아웃 형식이라, 문단·제목·표를 좌표와 글자 크기로 추론합니다. 원본 그대로의 복제가 아닙니다.',
        tech: 'pdf.js로 글자와 좌표 추출 → 줄·열 조립 → 구조 추론 → IR → HWPX',
        features: [
            '글자 크기로 제목 단계를 추론(본문보다 15% 이상 큰 줄을 크기순으로 H1~H6)',
            '줄바꿈으로 잘린 문장을 한 문단으로 다시 이어붙임',
            '괘선과 열 경계에서 표를 복원하며 가로·세로 병합, 셀 음영과 열 너비를 보존',
            '본문 그림과 굵게·기울임·글자색, 2단 문서의 읽기 순서를 보존',
            '들여쓴 줄은 목록으로 복원하고 들여쓰기 폭에서 중첩 단계를 계산',
            '추론에 쓴 근거(본문 크기·제목 크기·들여쓰기 폭)를 결과 카드에 표시',
        ],
        limits: [
            '중첩 표와 글꼴 이름은 제외합니다',
            '표 밖의 도형·벡터 장식과 테두리 색·굵기는 제외합니다',
            '스캔한 PDF는 글자 인식을 직접 고를 때만 변환합니다. 틀린 글자가 있을 수 있고 표 선·사진·도장은 빠집니다',
            '단 나눔·머리말/꼬리말·각주는 본문 흐름에 섞일 수 있습니다',
        ],
        tip: {
            title: '💡 원본 문서가 있나요?',
            steps: ['DOCX·HWP 같은 원본 문서 파일이 있다면 그 파일을 넣는 편이 항상 더 정확합니다. PDF는 원본이 없을 때 쓰는 경로입니다.'],
        },
    },
    md: {
        icon: '📝', svgIcon: 'icons/brand/markdown.svg', name: 'Markdown',
        quality: '★★★', available: true,
        desc: '문서 구조가 텍스트로 명확히 드러나는 형식이라 현재 서비스에서 가장 안정적인 입력 포맷입니다.',
        tech: 'marked.js 토큰 분석 → 자체 보정 → IR(중간 표현) → HWPX',
        features: [
            '제목(H1~H6), 문단, 목록, 표, 코드블록, 클릭 가능한 본문 링크를 중심으로 보존',
            '구두점에 붙은 **굵게**·따옴표·앰퍼샌드(&)·부등호(<,>)도 정확히 처리',
            'HTML sup·sub 태그로 적은 위·아래 첨자 유지',
            'GitHub Flavored Markdown 표와 머리행, 순서/비순서 목록, 태스크리스트(☑/□) 지원',
            '코드블록(검정 배경·흰 글자), 인라인 코드, 인용구(왼쪽 선·옅은 배경) 지원',
            'PNG/JPEG/GIF/BMP/WebP data URL과 CORS가 허용된 원격 이미지를 HWPX 그림으로 삽입',
            'GFM 각주([^id] 참조 + [^id]: 정의) → HWPX 각주 컨트롤 변환',
            'YAML frontmatter title: 필드를 문서 제목으로 자동 반영',
        ],
        limits: ['상대경로·CORS 차단 이미지는 대체 문구와 원본 링크로 보존', 'Markdown 표 칸의 그림은 설명 글만 남김(HTML 표의 그림은 옮김)', '복잡한 인라인 HTML과 사용자 정의 스타일은 제외 가능', '페이지 단위 레이아웃은 새 HWPX 기본 흐름으로 재구성'],
    },
    html: {
        icon: '🌐', svgIcon: 'icons/brand/html5.svg', name: 'HTML 문서',
        quality: '★★☆', available: true, badge: '베타',
        desc: 'HTML 소스의 문서 구조를 옮기며, 웹 화면에서 복사한 일반 텍스트도 문단으로 보존합니다.',
        tech: 'DOMParser API → DOM 트리 순회 → IR → HWPX',
        features: [
            'h1~h6, p, ul/ol, table, blockquote, strong/em, code 등 문서형 태그 중심 지원',
            '밑줄, 취소선, 위·아래 첨자, 일부 글자색처럼 텍스트에 붙은 인라인 서식 일부 보존',
            '들여쓴 중첩 목록과 표의 rowspan/colspan 병합 구조 보존',
            '본문과 표 칸의 그림을 원래 순서와 표시 크기로 옮기고 그림 설명(figcaption)도 보존 — 문서에 삽입된 그림과 접근이 허용된 인터넷 그림(PNG/JPEG/GIF/BMP/WebP)',
            '수식(MathML, KaTeX·MathJax가 만든 것 포함)은 고칠 수 있는 한글 수식으로 변환. 바꾸지 못한 수식은 한 줄 글자로 남기고 알림',
            '일반적으로 HTML 변환은 CSS 화면 배치보다 본문 의미 구조 보존이 우선',
        ],
        limits: ['웹 화면의 시각 배치와 CSS 레이아웃은 복제하지 않음', 'SVG 그림·CSS 배경 그림·그림에 걸린 링크는 옮기지 않음', '상대 경로·접근 차단 그림은 대체 문구로 남기고 결과에 알림', 'script·style·nav·footer 등 비본문 요소 무시'],
    },
    docx: {
        icon: '📘', svgIcon: 'icons/brand/microsoftword.svg', name: 'Word 문서 (DOCX)',
        quality: '★★★', available: true,
        desc: 'Word 내부 XML을 먼저 감사·정규화한 뒤 원본 용지, 기본 글자 크기·줄 간격, 표 격자·폭, 셀 다중 문단과 수동 줄바꿈을 보존합니다. 한컴과 Word의 배치 엔진 차이 때문에 페이지 수는 달라질 수 있습니다.',
        tech: 'JSZip → OOXML audit/repair → document.xml + styles/numbering/rels → IR v2 → HWPX',
        features: [
            '잘못된 자식 순서·소수 twip·undefined 속성·sectPr 위치를 감사하고 안전한 항목 자동 복구',
            '원본 용지·방향·여백과 기본 글자 크기·줄 간격, 제목·문단·번호·글머리 목록 추출',
            '글머리 기호·번호 매기기 스타일과 제목에 걸린 번호, 제목의 글자 크기와 굵기',
            '문단 들여쓰기·내어쓰기, 앞뒤 간격, 줄 간격, 탭과 목차 점선, 빈 줄. 글꼴 차이로 줄이 바뀌는 곳은 다를 수 있음',
            '굵게/기울임/밑줄/취소선/위·아래 첨자/글자색·강조색, 가운데·오른쪽 정렬 일부 보존',
            '표 폭·열 비율·정렬·셀 여백·다중 문단·수동 줄바꿈과 가로·세로 병합 보존',
            '표 테두리의 모양·굵기·색과 표 스타일의 머리행·첫 열·줄무늬 색 보존',
            '구역마다 다른 용지 방향·여백·머리글/바닥글·쪽 번호와 다단, 쪽 나눔·단 나눔 보존',
            '머리글/바닥글의 글·맞춤·그림(로고, 배경 그림)과 쪽 번호. 첫 쪽·짝수 쪽이 다른 문서와 머리글이 없는 표지 포함',
            '글상자 안의 글과 표, 워드 수식(분수·근호·합·행렬 등)을 한글 수식으로',
            '차트는 색을 살린 한글 차트와 값 표로, 스마트아트는 글 목록으로',
            'PNG/JPG/GIF/BMP/WebP 본문 이미지, 각주·미주, 주석 추출',
            '클릭 가능한 하이퍼링크(http/https/mailto) 보존',
            'EMF/WMF 벡터 그림과 끼워 넣은 개체의 미리 보기 그림을 원본 그대로 삽입',
        ],
        limits: ['Word와 한컴의 줄·표 나눔 엔진 차이로 페이지 수·줄 위치는 달라질 수 있음', '머리글/바닥글의 글자 서식·표 테두리·도형은 빠지고 쪽 번호는 아래쪽에 놓임. 첫 쪽에만 있는 머리글은 그 쪽의 글상자로 옮김', '테마는 단순화', '변경 추적 표시, 스마트아트의 모양은 빠짐', '글상자는 글만 본문으로 옮기고 위치와 테두리는 옮기지 않음', '숨긴 글은 옮기지 않고 개수를 알림'],
    },
    hwp: {
        icon: '🇰🇷', name: '한글 문서 (HWP)',
        quality: '★★☆', available: true, badge: '베타',
        desc: '구형 HWP 문서의 글과 표, 그림, 번호, 머리말, 각주를 HWPX로 옮기는 베타 입력입니다. HWPX는 변환 대상이 아니라 한컴오피스에서 바로 열 수 있는 출력 형식입니다.',
        tech: 'OLE2(HWP5)이면 @rhwp/core(WASM) 엔진이 HWPX 구조로 바꾸고, ZIP(HWPX)이면 바로 읽음 → 표·그림·문단 모양을 IR로 정리 → HWPX',
        features: [
            '표: 가로·세로 병합, 열 너비, 테두리, 칸 바탕색, 표 안의 표와 그림',
            '문단: 자동 번호와 글머리표, 들여쓰기, 정렬, 줄 간격, 글자 크기·색·굵게·밑줄·위아래 첨자, 링크',
            '문서: 용지·여백, 구역, 다단, 머리말·꼬리말, 쪽 번호, 각주·미주, 본문 그림',
            '암호 보호·손상 파일은 다시 저장하는 방법을 안내',
            '일반적으로 한글 문서는 한컴오피스에서 HWPX로 저장하는 편이 서식까지 보존되어 가장 안전',
        ],
        limits: ['원본 글꼴·장평·자간을 그대로 씀(본문 서식 처리를 설정 우선으로 바꾸면 고른 글꼴 하나로 통일)', '표 높이 차이로 쪽 나눔이 조금 다를 수 있음', '글상자·글맵시는 글만 본문으로 옮기고, 차트·동영상, 구형 HWP의 구역 설정에 있는 첫 쪽 번호 감추기는 옮기지 않음', '암호 보호 문서는 열 수 없음', '이미 HWPX인 파일은 변환보다 원본 사용을 권장'],
        tip: {
            title: '💡 한글에서 HWPX로 직접 저장하는 더 쉬운 방법',
            steps: [
                '한글 프로그램에서 파일을 엽니다',
                '[파일] → [다른 이름으로 저장] 선택 (단축키: alt + v)',
                '"파일 형식" 드롭다운에서 HWPX(*.hwpx) 선택',
                '저장하면 완료됩니다. 이 사이트에 업로드할 필요 없이 바로 사용할 수 있습니다.',
            ],
        },
        links: [
            {
                label: '📦 한컴 다운로드 센터 → HWPX 변환기',
                href: HWPX_CONVERTER_DOWNLOAD_URL,
                desc: '페이지 왼쪽 메뉴에서 [추가 기능(Add-in)] 선택 → 목록에서 "HWPX 변환기"를 찾아 다운로드하세요. HWP 파일 여러 개를 한 번에 HWPX로 변환하며, 한컴오피스 엔진을 사용해 서식 보존도가 가장 높습니다.',
            },
        ],
    },
    txt: {
        icon: '📄', name: '일반 텍스트 (TXT)',
        quality: '★★★', available: true,
        desc: '서식이 없는 만큼 내용 누락 위험이 낮고, 문단 중심 HWPX 생성에 적합합니다.',
        tech: '줄바꿈 패턴 분석 → 문단 구분 → IR → HWPX',
        features: [
            '빈 줄로 문단 자동 구분',
            'UTF-8 / EUC-KR 인코딩 자동 감지',
            '한글·영문·특수문자와 일부 이모지 처리',
            '일반적으로 TXT는 서식보다 원문 텍스트 보존에 가장 유리',
        ],
        limits: ['제목·표·굵게 같은 서식 정보 없음', '표처럼 보이는 텍스트도 일반 문단으로 처리될 수 있음'],
    },
    csv: {
        icon: '📊', svgIcon: 'icons/brand/microsoftexcel.svg', name: 'CSV / XLSX 스프레드시트',
        quality: '★★☆', available: true, badge: '베타',
        desc: '표 데이터의 행과 열을 HWPX 표로 옮기는 데 초점을 둔 입력 포맷입니다.',
        tech: 'CSV: RFC 4180 파서 / XLSX: SheetJS 라이브러리 → 표 IR → HWPX',
        features: [
            'CSV 전체 데이터 또는 XLSX의 보이는 시트를 모두 HWPX 표로 변환(시트 이름은 제목으로)',
            '엑셀에서 병합한 칸은 병합한 그대로, 칸 바탕색과 열 너비 비율도 유지',
            'XLSX 칸의 글자 색·굵게·기울임·밑줄·취소선·위아래 첨자·가로 맞춤과 웹·메일 링크를 유지(한 칸의 일부만 꾸민 글 포함)',
            'XLSX의 차트는 한글에서 편집할 수 있는 차트로, 그림은 그림으로 옮겨 그 시트의 표 아래에 배치',
            '첫 행을 표 머리행으로 처리하고 기본 표 테두리 적용',
            '빈 셀, 긴 텍스트, 한글·영문·특수문자 처리',
            '일반적으로 스프레드시트 변환은 데이터 표 보존이 우선이고 시각 서식은 보조',
        ],
        limits: ['숨긴 시트는 옮기지 않음(최대 20MB, 시트마다 20,000행·256열)', '글꼴·글자 크기·테두리·조건부 서식·도형은 옮기지 않음', '구형 XLS의 글자 서식·링크·차트·그림은 옮기지 않음(XLSX로 저장 후 변환)', '수식은 계산 결과값 중심으로 변환'],
    },
    json: {
        icon: '{ }', name: 'JSON 데이터',
        quality: '★★☆', available: true,
        desc: '데이터 구조를 사람이 읽는 문단·목록·표 형태로 펼쳐 쓰는 입력 포맷입니다.',
        tech: 'JSON.parse → 구조 분석 → IR → HWPX (IR 형식이면 직접 사용)',
        features: [
            '객체와 배열을 제목, 목록, 키-값 표 형태로 변환',
            '객체 배열은 키 합집합을 열로 사용하는 행형 표로 정리',
            'IR 형식 JSON을 직접 HWPX로 변환 가능 (고급 사용)',
            '일반적으로 JSON 변환은 원본 값 보존과 가독성 확보가 목표',
        ],
        limits: ['보고서형 편집 레이아웃을 자동 설계하지 않음', '깊은 중첩은 길게 펼쳐질 수 있음', '매우 큰 JSON(10MB+)은 처리 시간 증가'],
    },
    ipynb: {
        icon: '🔬', svgIcon: 'icons/brand/jupyter.svg', name: 'Jupyter Notebook (IPYNB)',
        quality: '★★☆', available: true,
        desc: '노트북의 설명, 코드, 텍스트 출력을 문서로 정리하는 용도에 맞춘 입력 포맷입니다.',
        tech: 'JSON 파싱 → cell_type별 처리(markdown/code/output) → IR → HWPX',
        features: [
            '마크다운 셀: 제목·표·코드블록 변환',
            '코드 셀: 등폭 코드블록으로 변환',
            '텍스트 출력 셀: 그대로 포함',
            '코드 셀 이미지 출력(PNG/JPEG, 그래프 등)을 HWPX 그림으로 변환',
            '일반적으로 노트북 변환은 실행 가능한 노트북 보존이 아니라 읽는 문서화가 목표',
        ],
        limits: ['차트 라이브러리의 인터랙티브·위젯 출력 미지원(정적 이미지만 변환)', '실행 상태·메타데이터 미보존, 바꾸지 못한 LaTeX 수식은 원문 글자로 남김'],
    },
    pptx: {
        icon: '📑', svgIcon: 'icons/brand/microsoftpowerpoint.svg', name: 'PowerPoint (PPTX)',
        quality: '★☆☆', available: true, badge: '베타',
        desc: '슬라이드의 텍스트를 순서대로 문서로 옮기는 데 초점을 둔 입력 포맷입니다. 슬라이드 레이아웃은 재현하지 않습니다.',
        tech: 'JSZip → presentation.xml 슬라이드 순서 확인 → slideN.xml 도형 순서대로 텍스트·표·그림 추출 → IR',
        features: [
            '슬라이드 순서대로 제목·본문 텍스트를 문서로 정리',
            '제목 placeholder는 제목으로, 글머리 기호가 있는 문단은 목록으로 변환(레이아웃에서 물려받은 글머리 포함)',
            '굵게·기울임·밑줄·취소선·위아래 첨자·글자색과 웹·메일 링크를 유지. 흰 종이에서 읽기 어려운 밝은 글자색은 검은 글자로',
            '슬라이드 안 표(가로/세로 병합 포함)를 HWPX 표로 변환하고 칸 바탕색과 머리행 색, 칸 안 문단과 가운데·오른쪽 맞춤을 유지',
            'PNG/JPG/GIF/BMP/EMF/WMF 슬라이드 그림을 HWPX 그림으로 변환',
            '차트는 색을 살린 한글 차트와 값 표로, 스마트아트는 글 목록으로. 폭포처럼 새로 나온 차트는 파일에 든 미리 보기 그림으로',
            '발표자 노트를 각 슬라이드 본문 뒤에 "[발표자 노트]" 문단으로 포함',
            '일반적으로 슬라이드 변환은 발표 자료의 텍스트·표·그림 내용을 다시 읽기 좋은 문서로 정리하는 것이 목표',
        ],
        limits: ['슬라이드 레이아웃·디자인·애니메이션 재현 불가(도형 위치 무시하고 순서대로만 나열)', '제목의 글자색과 링크, 글꼴·글자 크기, 본문 문단 맞춤, 형광펜, 표 줄무늬 색·테두리는 옮기지 않음', '도형(텍스트 상자 제외) 미지원', '스마트아트의 모양은 빠지고, 끼워 넣은 엑셀·워드 개체는 미리 보기 그림만 옮김'],
    },
    odt: {
        icon: '📃', name: '오픈 문서 (ODT)',
        quality: '★★☆', available: true, badge: '베타',
        desc: 'LibreOffice·OpenOffice·Word가 저장하는 OpenDocument Text입니다. 글과 서식, 표, 그림, 용지 설정을 옮깁니다.',
        tech: 'JSZip → content.xml·styles.xml(자동·부모 스타일) → IR v2 → HWPX',
        features: [
            '제목 단계와 개요 번호, 문단 맞춤·들여쓰기·간격·줄 간격, 쪽 나눔과 다단',
            '굵게·기울임·밑줄·취소선·위아래 첨자·글자색·바탕색·글자 크기(부모 스타일에서 물려받은 것 포함), 웹·메일 링크',
            '번호·글머리표 목록의 중첩과 중간에 끊겼다 이어지는 번호',
            '표의 가로·세로 병합, 칸 바탕색, 열 너비 비율, 칸 안 여러 문단·목록·그림, 머리행 반복',
            'PNG/JPG/GIF/BMP/EMF/WMF 그림과 크기·설명, 각주·미주(각주로)',
            '용지 크기·방향·여백, 구역마다 다른 머리글·바닥글(맞춤과 그림, 첫 쪽·왼쪽 쪽 전용 포함)과 쪽 번호',
        ],
        limits: ['글상자와 도형은 글만 본문으로 옮기고 위치·모양은 빠짐', '바꾸지 못한 수식은 한 줄 글자로 남기고, 차트는 파일에 미리 보기 그림이 있을 때만 그림으로 옮김', '주석(메모), 숨긴 글, 변경 추적으로 지운 글은 옮기지 않음', '글꼴, 제목의 링크, 머리글의 글자 서식은 옮기지 않음', '암호가 걸린 파일은 암호를 풀어 저장해야 함'],
    },
    rtf: {
        icon: '📃', name: '서식 있는 텍스트 (RTF)',
        quality: '★★☆', available: true, badge: '베타',
        desc: 'Word·한글·워드패드·메일 프로그램이 저장하는 Rich Text Format입니다. 글과 서식, 표, 그림, 용지 설정을 옮깁니다.',
        tech: 'RTF 제어 문자 → 워드 문서 구조(DOCX XML) → DOCX 해석기 → IR v2 → HWPX',
        features: [
            '제목 단계, 문단 맞춤·들여쓰기·간격·줄 간격, 쪽 나눔과 다단',
            '굵게·기울임·밑줄·취소선·위아래 첨자·글자색·바탕색·글자 크기, 웹·메일 링크',
            '번호·글머리표 목록과 중첩(워드패드의 글머리표 포함)',
            '표의 가로·세로 병합, 칸 바탕색, 열 너비 비율, 칸 안 여러 문단과 표 속의 표, 머리행 반복',
            'PNG/JPG/BMP/EMF/WMF 그림과 크기, 각주·미주(각주로)·주석(각주로), 워드 수식',
            '용지 크기·방향·여백, 구역마다 다른 머리글·바닥글(맞춤과 그림, 첫 쪽·왼쪽 쪽 전용 포함)과 쪽 번호',
        ],
        limits: ['글상자는 글만 본문으로 옮기고, 도형은 빠짐', '숨긴 글과 변경 추적으로 지운 글은 옮기지 않음', '글꼴, 제목의 링크, 머리글의 글자 서식은 옮기지 않음', '한글에서 RTF로 저장하면 표 속의 표와 번호 모양이 한글 쪽에서 먼저 풀림. 한글 문서는 HWP·HWPX를 그대로 넣는 것이 나음'],
    },
    epub: {
        icon: '📚', name: '전자책 (EPUB)',
        quality: '★★☆', available: true, badge: '베타',
        desc: '전자책(EPUB 2·3)의 글을 차례대로 한 문서로 옮기는 입력 포맷입니다. 책의 디자인은 재현하지 않습니다.',
        tech: 'JSZip → 책 정보(OPF)의 차례대로 XHTML 읽기 → HTML 해석기 → IR',
        features: [
            '책의 차례대로 장을 잇고, 장(파일)마다 새 쪽에서 시작',
            '제목·문단·목록·표(병합 포함)·인용·굵게·기울임과 웹·메일 링크를 유지',
            '책 안의 PNG/JPG/GIF/BMP 그림과 표지를 HWPX 그림으로 변환(WebP는 PNG로 바꿔 넣음)',
            '각주 표시가 있는 EPUB 3 각주와 미주는 한글 각주로, 표시가 없는 각주는 본문의 글로',
            '수식(MathML)은 고칠 수 있는 한글 수식으로',
            '한자 위의 읽는 소리(루비)는 "글(읽기)"로',
            '차례 밖의 글(부록·해답 등)은 문서 끝에',
        ],
        limits: ['잠긴 책(DRM)은 변환할 수 없음', '책의 글꼴·글자 크기·맞춤 등 CSS 모양은 옮기지 않음', '목차 쪽과 책 안에서 오가는 링크는 옮기지 않음(링크의 글은 남김)', 'SVG 그림·소리·동영상은 옮기지 않고, 바꾸지 못한 수식은 한 줄 글자로 남김', '그림은 하나에 8MB, 모두 20MB까지'],
    },
};

const FONT_DOWNLOADS = [
    {
        name: 'Noto Sans KR',
        family: 'Noto Sans KR',
        systemNames: ['Noto Sans KR', 'NotoSansKR', 'Noto Sans KR Regular'],
        desc: 'Google/Adobe 계열의 넓은 문자 지원 고딕체입니다. 웹 UI 미리보기와 일반 문서용으로 무난합니다.',
        local: ['fonts/NotoSansKR-Regular.ttf', 'Font/NotoSansKR-Regular.ttf', 'Font/Noto_Sans_KR/NotoSansKR-Regular.ttf'],
        official: 'https://fonts.google.com/noto/specimen/Noto+Sans+KR?preview.script=Kore&preview.lang=ko_Kore',
    },
    {
        name: '나눔고딕',
        family: 'NanumGothic',
        systemNames: [
            '나눔고딕 보통', '나눔고딕', '나눔고딕 Regular', '나눔고딕OTF', '나눔고딕OTF Regular',
            'NanumGothic', 'NanumGothic Regular', 'NanumGothic-Regular', 'NanumGothicOTF', 'NanumGothicOTF Regular',
            'Nanum Gothic', 'Nanum Gothic Regular', 'Nanum Gothic-Regular', 'Nanum Gothic OTF', 'Nanum Gothic OTF Regular'
        ],
        desc: '네이버 배포 한글 고딕체입니다. 국내 사용자에게 익숙하고 일반 문서에 잘 맞습니다.',
        local: ['fonts/NanumGothic.ttf', 'Font/NanumGothic.ttf', 'Font/NanumGothic/NanumGothic.ttf'],
        official: 'https://hangeul.naver.com/font',
    },
    {
        name: 'KoPub돋움체',
        family: 'KoPub돋움체',
        systemNames: ['KoPub돋움체', 'KoPub돋움체 Medium', 'KoPub World Dotum Medium', 'KoPubWorldDotum Medium', 'KoPubDotumMedium'],
        desc: '한국출판인회의 배포 공공 라이선스 돋움체입니다. 출판·공공 문서에 잘 어울리며 무료로 사용할 수 있습니다.',
        local: ['fonts/KoPubWorldDotum-Medium.ttf', 'Font/KoPubDotumMedium.ttf', 'Font/kopub/KoPubDotumMedium.ttf'],
        official: 'https://www.kopus.org/biz-electronic-font2/',
    },
    {
        name: 'Pretendard GOV Variable',
        family: 'Pretendard GOV Variable',
        systemNames: [
            'Pretendard GOV Variable', 'Pretendard GOV',
            'Pretendard GOV Variable Regular', 'Pretendard GOV Variable 보통',
            'Pretendard', 'Pretendard 보통', 'PretendardGOVVariable'
        ],
        desc: '오픈소스로 공개된 공공 라이선스 현대 고딕체입니다. 디지털 행정 문서에 잘 어울립니다.',
        local: ['fonts/PretendardGOVVariable.ttf'],
        official: 'https://github.com/orioncactus/pretendard/releases/tag/v1.3.9',
    },
];

const QUALITY_FORMATS = ['md', 'html', 'docx', 'pptx', 'txt', 'csv', 'json', 'ipynb', 'hwp'];
const FORMAT_QUALITY_METRICS = {
    md:    { conversion: 94, success: 97, risk: '낮음',     next: '표 셀 run 계약(표 안 링크·이미지)과 상대경로 이미지 묶음 업로드 지원을 추가하면 고급 문서 보존률이 오른다.' },
    html:  { conversion: 68, success: 88, risk: '중간',     next: 'CSS 중 일부(color/background/text-align)만 안전 allowlist로 승격하고, 상대 경로 그림을 HTML과 함께 올리는 방법을 더한다.' },
    docx:  { fileDiagnostic: true, risk: '파일별', next: '변환 전에 OOXML 결함을 진단·정규화하고, 결과 카드의 문단·표·행·셀·줄바꿈 수와 한컴 PDF 전수 렌더로 품질을 판정한다.' },
    pptx:  { conversion: 48, success: 83, risk: '높음',     next: '슬라이드 배경색/테마, 도형(텍스트 상자 외)의 순서 보존을 단계적으로 추가하면 보존률이 오른다.' },
    txt:   { conversion: 88, success: 97, risk: '낮음',     next: '표처럼 보이는 탭/공백 열을 선택적으로 표 IR로 승격하는 실험을 관리자 모드에서 검증한다.' },
    csv:   { conversion: 82, success: 94, risk: '낮음',     next: 'XLSX 테두리와 조건부 서식 색을 검토한다.' },
    json:  { conversion: 76, success: 90, risk: '중간',     next: '깊은 중첩 요약 규칙과 큰 JSON 스트리밍/샘플링 미리보기를 추가한다.' },
    ipynb: { conversion: 78, success: 88, risk: '중간',     next: '차트 라이브러리 위젯 출력, 실행 결과 접기 옵션을 단계적으로 추가한다.' },
    hwp:   { fileDiagnostic: true, risk: '파일별', next: '표 높이를 더 맞추면 쪽 나눔이 원본에 더 가까워진다. HWPX 재저장 안내는 최고 품질 경로로 계속 유지한다.' },
};

const QUALITY_HISTORY = [
    {
        version: '4.10.30',
        date: '2026-07-01',
        summary: '현재 기준. PPTX 발표자 노트 추출 지원(v4.10.30) — 각 슬라이드 본문 뒤에 "[발표자 노트]" 문단으로 포함.',
        scores: { md: 94, html: 68, docx: 85, pptx: 48, txt: 88, csv: 82, json: 76, ipynb: 78, hwp: 55 },
    },
    {
        version: '4.10.28',
        date: '2026-07-01',
        summary: 'DOCX 주석(comments.xml)을 각주 형태로 추출 지원(v4.10.28) — 이전에는 주석이 통째로 무시됐음.',
        scores: { md: 94, html: 68, docx: 85, pptx: 42, txt: 88, csv: 82, json: 76, ipynb: 78, hwp: 55 },
    },
    {
        version: '4.10.27',
        date: '2026-07-01',
        summary: 'HWP5 바이너리 본문 텍스트 추출을 @rhwp/core(WASM) 엔진으로 지원(v4.10.27) — 이전에는 파싱 실패 안내만 반환했음.',
        scores: { md: 94, html: 68, docx: 80, pptx: 42, txt: 88, csv: 82, json: 76, ipynb: 78, hwp: 55 },
    },
    {
        version: '4.10.10',
        date: '2026-07-01',
        summary: 'PPTX 신규 추가(슬라이드 텍스트·표·그림, v4.10.8~10), IPYNB 코드 셀 이미지 출력 지원(v4.10.7) 반영.',
        scores: { md: 94, html: 68, docx: 80, pptx: 42, txt: 88, csv: 82, json: 76, ipynb: 78, hwp: 25 },
    },
    {
        version: '4.7.17',
        date: '2026-06-28',
        summary: 'MD GFM 각주·WebP·frontmatter(v4.7.15), DOCX 목록·하이퍼링크·WMF fallback·WebP(v4.7.16) 반영.',
        scores: { md: 94, html: 68, docx: 80, txt: 88, csv: 82, json: 76, ipynb: 70, hwp: 25 },
    },
    {
        version: '4.6.23',
        date: '2026-06-26',
        summary: '직접 입력 미리보기 HTML 복사와 관리자 품질 평가를 포함한 구조 검증 중심 품질 기준.',
        scores: { md: 92, html: 68, docx: 72, txt: 88, csv: 82, json: 76, ipynb: 70, hwp: 25 },
    },
    {
        version: '4.6.4',
        date: '2026-06-24',
        summary: 'Markdown/IPYNB 링크와 data URL 그림, 위험 URL 차단, 직접 입력 동등성 회귀가 안정화된 기준점.',
        scores: { md: 88, html: 64, docx: 70, txt: 86, csv: 80, json: 74, ipynb: 66, hwp: 25 },
    },
    {
        version: '4.5.20',
        date: '2026-06-24',
        summary: '직접 입력 MD/HTML/TXT/CSV/JSON parity 검증을 도입한 기준점.',
        scores: { md: 84, html: 60, docx: 68, txt: 84, csv: 78, json: 72, ipynb: 62, hwp: 25 },
    },
    {
        version: '4.4.8',
        date: '2026-06-23',
        summary: 'FORMAT_INFO를 실제 파서 구현 범위 기준으로 재작성해 보존/손실 안내를 정렬한 기준점.',
        scores: { md: 80, html: 56, docx: 58, txt: 82, csv: 74, json: 66, ipynb: 58, hwp: 22 },
    },
];

function getQualityMetric(ext) {
    return FORMAT_QUALITY_METRICS[ext] || { conversion: 0, success: 0, risk: '확인 필요', next: '구현 범위를 먼저 정의해야 합니다.' };
}

function metricClass(value) {
    if (value >= 85) return 'is-high';
    if (value >= 65) return 'is-mid';
    return 'is-low';
}

function renderQualityBar(value) {
    const n = Math.max(0, Math.min(100, Number(value) || 0));
    return `<span class="quality-meter ${metricClass(n)}"><span data-ir-width="${n}"></span></span>`;
}

function initQualityPanel() {
    const panel = document.getElementById('panel-quality');
    if (!panel) return;
    // eslint-disable-next-line no-unsanitized/property -- renderQualityPanel() uses escHtml() for all dynamic values
    panel.innerHTML = renderQualityPanel();
    applyIrStyles(panel);
}

function renderQualityPanel() {
    const rows = QUALITY_FORMATS.map(ext => {
        const info = getFormatInfoForExt(ext);
        const metric = getQualityMetric(ext);
        const limits = (info?.limits || []).slice(0, 3).map(item => `<li>${escHtml(item)}</li>`).join('');
        return `
            <article class="format-quality-card">
                <div class="format-quality-head">
                    <div>
                        <strong>${escHtml(info?.name || ext.toUpperCase())}</strong>
                        <span>${escHtml(info?.tech || '')}</span>
                    </div>
                    <em class="quality-risk quality-risk-${metric.risk === '높음' ? 'high' : metric.risk === '중간' ? 'mid' : 'low'}">${escHtml(metric.risk)}</em>
                </div>
                ${metric.fileDiagnostic ? `
                <div class="quality-file-diagnostic">
                    <strong>고정 점수 대신 파일별 실측</strong>
                    <span>입력 결함, 구조 개수, 원본 용지, 표 격자, 수동 줄바꿈을 변환할 때마다 검사합니다.</span>
                </div>
                ` : `<div class="quality-score-grid">
                    <div>
                        <span>변환률 <i class="quality-est-tag" title="실측이 아닌 추정치">추정</i></span>
                        <b>${metric.conversion}%</b>
                        ${renderQualityBar(metric.conversion)}
                    </div>
                    <div>
                        <span>성공률 <i class="quality-est-tag" title="실측이 아닌 추정치">추정</i></span>
                        <b>${metric.success}%</b>
                        ${renderQualityBar(metric.success)}
                    </div>
                </div>`}
                <div class="format-quality-columns">
                    <div>
                        <h4>현재 제한사항</h4>
                        <ul>${limits}</ul>
                    </div>
                    <div>
                        <h4>개선 방안</h4>
                        <p>${escHtml(metric.next)}</p>
                    </div>
                </div>
            </article>
        `;
    }).join('');

    const history = QUALITY_HISTORY.map(item => `
        <section class="quality-history-item">
            <div class="quality-history-head">
                <strong>v${escHtml(item.version)}</strong>
                <span>${escHtml(item.date)}</span>
            </div>
            <p>${escHtml(item.summary)}</p>
            <div class="quality-history-bars">
                ${QUALITY_FORMATS.map(ext => {
                    const info = getFormatInfoForExt(ext);
                    const score = item.scores[ext] || 0;
                    return `<span title="${escHtml(info?.name || ext)} ${score}%"><b>${escHtml(ext.toUpperCase())}</b>${renderQualityBar(score)}</span>`;
                }).join('')}
            </div>
        </section>
    `).join('');

    return `
        <section class="format-quality-intro">
            <strong>포맷별 변환 품질 평가 <span class="quality-est-tag">추정치</span></strong>
            <p>이 지표는 사용자 파일 원격 수집 통계가 아니라, 현재 파서 구현 범위와 golden/게이트 fixture 기준의 추정 품질입니다. <b>변환률</b>은 원본 내용·서식이 얼마나 옮겨졌는지(내용 보존도), <b>성공률</b>은 오류 없이 한글에서 열리는 파일이 나오는지(생성 안정성)를 뜻합니다. 둘은 다른 축이라 성공률이 높아도 변환률은 낮을 수 있습니다.</p>
        </section>
        <section class="quality-cadence">
            <strong>평가 주기</strong>
            <span>자동 평가는 릴리스마다 golden/게이트 기준으로 갱신합니다.</span>
            <span>DOCX·ODT·RTF·HTML·XLSX처럼 서식 보존이 걸린 항목은 관련 파서나 렌더러를 바꿀 때마다 한컴 수동 확인을 별도로 요청합니다.</span>
            <span>정기 재평가는 fixture가 늘어난 경우 또는 월 1회 점검 때 수치를 다시 조정합니다.</span>
        </section>
        <div class="format-quality-grid">${rows}</div>
        <section class="quality-plan">
            <h3>검토 의견과 계획</h3>
            <ol>
                <li>단기: HTML 그림, 직접 입력 미리보기, 관리자 품질 리포트를 분리 배포해 UI 회귀 시 부분 롤백 가능하게 유지합니다.</li>
                <li>중기: 표 셀 run 계약, XLSX 다중 시트, DOCX 목록 번호를 공통 IR 확장으로 설계합니다.</li>
                <li>장기: 포맷별 fixture 수를 늘려 추정 지표를 실제 테스트 통과율로 대체하고, 한컴 수동 확인 항목을 릴리스 체크리스트에 연결합니다.</li>
            </ol>
        </section>
        <section class="quality-history">
            <h3>버전/일자별 추이</h3>
            ${history}
        </section>
    `;
}

/** 포맷 카드 클릭 → 상세 정보 팝업 표시 */
function initFormatCards() {
    document.querySelectorAll('.format-card').forEach(card => {
        decorateFormatCard(card);
        const openCard = () => {
            const ext = card.dataset.ext || '';
            if (ext) openFormatModal(ext);
        };
        card.addEventListener('click', openCard);
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openCard();
            }
        });
    });

    document.getElementById('close-format-modal')
        ?.addEventListener('click', closeFormatModal);
    document.getElementById('format-modal')
        ?.addEventListener('click', e => {
            if (e.target.id === 'format-modal') closeFormatModal();
        });
}

function decorateFormatCard(card) {
    const ext = card.dataset.ext || '';
    const info = getFormatInfoForExt(ext);
    if (!info) return;
    const badge = card.querySelector('.card-badge');
    if (badge && info.available && !info.badge) badge.textContent = '입력 가능';
    const qualityEl = card.querySelector('.card-quality');
    if (qualityEl) {
        qualityEl.innerHTML = `
            <span class="card-quality-stars">${escHtml(info.quality || '')}</span>
            <span class="card-quality-label">${escHtml(qualityText(info.quality))}</span>
        `;
    }
}

function openFormatModal(ext) {
    const info = FORMAT_INFO[ext];
    if (!info) return;
    const modal = document.getElementById('format-modal');
    if (!modal) return;

    const titleEl = document.getElementById('fmt-modal-title');
    if (info.svgIcon) {
        titleEl.innerHTML = `<img src="${escHtml(info.svgIcon)}" class="fmt-modal-brand-icon" aria-hidden="true"> ${escHtml(info.name)}`;
    } else {
        titleEl.textContent = `${info.icon} ${info.name}`;
    }

    const badgeClass = info.available ? (info.badge ? 'badge-beta' : 'badge-available') : 'badge-soon';
    const badgeLabel = info.badge || '지원됨';

    let html = `<div class="fmt-modal-quality">`;
    html    += `<span class="fmt-quality-stars">${info.quality}</span>`;
    html    += `<span class="card-badge ${badgeClass}">${badgeLabel}</span>`;
    html    += `</div>`;
    html    += `<p class="fmt-modal-desc">${info.desc}</p>`;
    html    += `<div class="fmt-modal-section"><h4>변환 방식</h4>`;
    html    += `<p class="fmt-tech">${info.tech}</p></div>`;

    if (info.features?.length) {
        html += `<div class="fmt-modal-section"><h4>지원 기능</h4><ul>`;
        info.features.forEach(f => { html += `<li>${f}</li>`; });
        html += `</ul></div>`;
    }
    if (info.limits?.length) {
        html += `<div class="fmt-modal-section"><h4>제한사항</h4><ul class="fmt-limits">`;
        info.limits.forEach(l => { html += `<li>${l}</li>`; });
        html += `</ul></div>`;
    }
    if (info.tip) {
        html += `<div class="fmt-modal-tip"><strong>${info.tip.title}</strong><ol>`;
        info.tip.steps.forEach(s => { html += `<li>${s}</li>`; });
        html += `</ol></div>`;
    }
    if (info.links?.length) {
        html += `<div class="fmt-modal-section fmt-modal-links">`;
        info.links.forEach(link => {
            html += `<a class="fmt-modal-link-btn" href="${link.href}" target="_blank" rel="noopener noreferrer">${link.label}</a>`;
            if (link.desc) html += `<p class="fmt-modal-link-desc">${link.desc}</p>`;
        });
        html += `</div>`;
    }

    // eslint-disable-next-line no-unsanitized/property -- html built entirely from FORMAT_INFO hardcoded constants, no user input
    document.getElementById('fmt-modal-body').innerHTML = html;

    openModal(modal);
}

function closeFormatModal() {
    closeModal(document.getElementById('format-modal'));
}

async function hasLocalFont(path) {
    try {
        const res = await fetch(path, { method: 'HEAD', cache: 'no-store' });
        return res.ok;
    } catch (_) {
        return false;
    }
}

async function findLocalFont(paths) {
    for (const path of paths) {
        if (await hasLocalFont(path)) return path;
    }
    return '';
}

/**
 * 캔버스 텍스트 폭 비교로 시스템 폰트 설치 여부 감지.
 * 권한(queryLocalFonts)·CDN 불필요, 전 브라우저 동작. 대상 폰트로 렌더한 폭이
 * 일반 대체글꼴(monospace/serif/sans-serif)과 다르면 그 폰트가 설치된 것으로 판단.
 * 한글·라틴·한자를 섞은 표본을 써서 한글 전용 글꼴도 안정적으로 구분한다.
 */
function isFontInstalledByMeasure(name) {
    try {
        if (!isFontInstalledByMeasure._ctx) {
            isFontInstalledByMeasure._ctx = document.createElement('canvas').getContext('2d');
        }
        const ctx = isFontInstalledByMeasure._ctx;
        if (!ctx) return false;
        const sample = '한글ABCmwWil漢字가나다라微嶺';
        const widthOf = family => { ctx.font = `72px ${family}`; return ctx.measureText(sample).width; };
        // 3개 대체글꼴 중 하나라도 폭이 달라지면 설치된 것 (기본 한글 글꼴과 겹치는 경우 대비)
        return ['monospace', 'serif', 'sans-serif'].some(base => widthOf(`"${name}", ${base}`) !== widthOf(base));
    } catch (_) { return false; }
}

function isFontInstalledByPixels(name) {
    try {
        if (!isFontInstalledByPixels._canvas) {
            isFontInstalledByPixels._canvas = document.createElement('canvas');
            isFontInstalledByPixels._canvas.width = 360;
            isFontInstalledByPixels._canvas.height = 96;
            isFontInstalledByPixels._ctx = isFontInstalledByPixels._canvas.getContext('2d', { willReadFrequently: true });
        }
        const canvas = isFontInstalledByPixels._canvas;
        const ctx = isFontInstalledByPixels._ctx;
        if (!canvas || !ctx) return false;
        const sample = '가나다라마바사 ABCD 1234';
        const signature = family => {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = '#000';
            ctx.font = `48px ${family}`;
            ctx.textBaseline = 'top';
            ctx.fillText(sample, 8, 8);
            const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            let hash = 0;
            let ink = 0;
            for (let i = 3; i < data.length; i += 16) {
                const alpha = data[i];
                if (alpha) ink += alpha;
                hash = ((hash << 5) - hash + alpha) | 0;
            }
            return `${ink}:${hash}`;
        };
        return ['monospace', 'serif', 'sans-serif'].some(base => {
            const fallback = signature(base);
            const candidate = signature(`"${name}", ${base}`);
            return candidate !== fallback;
        });
    } catch (_) { return false; }
}

async function isSystemFontInstalled(names, localFontsList = null) {
    const norm = s => String(s || '').toLowerCase().replace(/[\s_\-()]+/g, '');
    // 1) queryLocalFonts() — 현재 사용자 설치 폰트까지 (공백·대소문자 정규화 + 굵기 접미사 보완)
    if (localFontsList !== null) {
        const pool = [];
        for (const f of localFontsList) pool.push(norm(f.family), norm(f.fullName), norm(f.postscriptName));
        const exact = new Set(pool);
        if (names.some(n => exact.has(norm(n)))) return true;
        // "NanumGothic" 조회 시 "NanumGothicBold" 등 굵기 변형도 설치로 인정 (접두 4자 이상)
        if (names.some(n => { const k = norm(n); return k.length >= 4 && pool.some(p => p && p.startsWith(k)); })) return true;
    }
    // 2) 캔버스 폭 측정 — 권한 없이도 동작하는 신뢰성 높은 방법 (나눔고딕 미인식 문제 해결)
    if (names.some(isFontInstalledByMeasure)) return true;
    if (names.some(isFontInstalledByPixels)) return true;
    // 3) 폴백: FontFace local() — 설치된 시스템 폰트 이름만 확인한다.
    for (const name of names) {
        try {
            const font = new FontFace('__detect__', `local("${name}")`);
            await font.load();
            return true;
        } catch (_) {}
    }
    return false;
}

function normalizeFontRegistrationName(value) {
    return String(value || '').toLowerCase().replace(/[\s_\-()]+/g, '');
}

function hasExactLocalFontName(localFontsList, name) {
    const target = normalizeFontRegistrationName(name);
    return Array.from(localFontsList || []).some(font =>
        [font.family, font.fullName, font.postscriptName]
            .some(value => normalizeFontRegistrationName(value) === target));
}

async function canLoadExactLocalFont(name) {
    try {
        const font = new FontFace('__tohwpx_exact_font__', `local("${name}")`);
        await font.load();
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Pretendard GOV Variable 선택 시 현재 PC의 실제 등록명을 HWPX 주 글꼴명으로 결정한다.
 * queryLocalFonts가 허용되면 정확한 등록명을 우선하고, 미지원/거부 시 local()로 보조 감지한다.
 * 둘 다 판별할 수 없으면 배포 TTF의 내부 패밀리명인 Variable을 기본값으로 사용한다.
 */
async function resolveOutputFontName(selectedName, localFontsOverride) {
    if (selectedName !== 'Pretendard GOV Variable') return selectedName;

    let localFontsList = localFontsOverride;
    if (localFontsList === undefined && 'queryLocalFonts' in window) {
        try { localFontsList = await window.queryLocalFonts(); } catch (_) { localFontsList = null; }
    }

    if (localFontsList !== null && localFontsList !== undefined) {
        if (hasExactLocalFontName(localFontsList, 'Pretendard GOV Variable')) return 'Pretendard GOV Variable';
        if (hasExactLocalFontName(localFontsList, 'Pretendard GOV')) return 'Pretendard GOV';
        return 'Pretendard GOV Variable';
    }

    if (await canLoadExactLocalFont('Pretendard GOV Variable')) return 'Pretendard GOV Variable';
    if (await canLoadExactLocalFont('Pretendard GOV')) return 'Pretendard GOV';
    return 'Pretendard GOV Variable';
}

function formatFontDescription(desc) {
    const splitAt = desc.indexOf('. ');
    if (splitAt === -1) return escHtml(desc);
    const firstSentence = desc.slice(0, splitAt + 1);
    const rest = desc.slice(splitAt + 2);
    return `${escHtml(firstSentence)}<br>${escHtml(rest)}`;
}

async function renderFontGuide() {
    const el = document.getElementById('font-guide-list');
    if (!el) return;

    // eslint-disable-next-line no-unsanitized/property -- FONT_DOWNLOADS is a hardcoded constant; download links are from static paths
    el.innerHTML = FONT_DOWNLOADS.map((font, index) => `
        <section class="font-guide-item">
            <div>
                <h3>${escHtml(font.name)}</h3>
                <p>${formatFontDescription(font.desc)}</p>
                <p class="font-guide-sample" data-font-family="${escHtml(font.family || font.name)}">문서를 한글(HWPX)로 변환합니다 123</p>
            </div>
            <div class="font-guide-actions" data-font-index="${index}">
                <span class="font-guide-local-missing">확인 중...</span>
                <a class="font-official-link" href="${escHtml(font.official)}" target="_blank" rel="noopener">공식 사이트</a>
            </div>
        </section>
    `).join('');
    applyIrStyles(el);

    // 각 예시글에 폰트 패밀리 즉시 적용 — 설치된 폰트는 바로 실제 글꼴로 렌더링
    el.querySelectorAll('[data-font-family]').forEach(sample => {
        const family = sample.dataset.fontFamily;
        if (family) sample.style.fontFamily = `'${family}', 'Malgun Gothic', sans-serif`;
    });

    // queryLocalFonts() 한 번만 호출 — 현재 사용자 설치 폰트 포함, 권한 허용 시
    let localFontsList = null;
    if ('queryLocalFonts' in window) {
        try { localFontsList = await window.queryLocalFonts(); } catch (_) {}
    }

    await Promise.all(FONT_DOWNLOADS.map(async (font, i) => {
        const box = el.querySelector(`[data-font-index="${i}"]`);
        if (!box) return;
        const [isInstalled, localPath] = await Promise.all([
            isSystemFontInstalled(font.systemNames || [font.name], localFontsList),
            findLocalFont(font.local),
        ]);
        const official = `<a class="font-official-link" href="${escHtml(font.official)}" target="_blank" rel="noopener">공식 사이트</a>`;
        if (isInstalled) {
            box.innerHTML = `<span class="font-installed-badge">설치됨 ✓</span>${official}`;
            box.closest('section')?.querySelector('.font-guide-sample')?.classList.add('font-sample-live');
        } else if (localPath) {
            box.innerHTML = `<a href="${escHtml(localPath)}" download>TTF 다운로드</a>${official}`;
        } else {
            box.innerHTML = `<span class="font-guide-local-missing">미설치</span>${official}`;
        }
    }));
}

function showFontGuide() {
    const modal = document.getElementById('font-guide-modal');
    if (!modal) return;
    openModal(modal);
    renderFontGuide();
}

function closeFontGuide() {
    closeModal(document.getElementById('font-guide-modal'));
}


// ─────────────────────────────────────────────────────────────────────────
// [옵션 패널]
//   상단 제목 블록(없음/넣기) + 사용자 지정 제목 + IR 미리보기 토글
// ─────────────────────────────────────────────────────────────────────────
function initOptions() {
    // 상단 제목 블록 선택 (라디오 카드: plain/titleblock/cover-unit/cover-annual)
    document.querySelectorAll('input[name="doc-type"]').forEach(radio => {
        radio.addEventListener('change', () => {
            if (radio.checked) {
                state.docType = radio.value;
                scheduleSelectedFileIrAnalysis();
            }
        });
    });

    // 사용자 지정 제목 입력
    const titleEl = document.getElementById('doc-title');
    if (titleEl) {
        titleEl.addEventListener('input', () => {
            state.customTitle = titleEl.value.trim();
            scheduleSelectedFileIrAnalysis();
        });
    }

    for (const [id, key] of [['doc-summary', 'docSummary'], ['doc-keywords', 'docKeywords']]) {
        document.getElementById(id)?.addEventListener('input', event => { state[key] = event.target.value.trim(); });
    }
    initTemplateImport();

    // 문서 제목 기준 (문서 첫 문장/파일 이름/직접 입력)
    const titleSourceBtns = document.querySelectorAll('.seg-btn[data-title-source]');
    if (titleSourceBtns.length) {
        applyTitleSourceUi(state.titleSource);
        titleSourceBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                state.titleSource = ['heading', 'filename', 'custom'].includes(btn.dataset.titleSource)
                    ? btn.dataset.titleSource
                    : 'heading';
                applyTitleSourceUi(state.titleSource);
                scheduleSelectedFileIrAnalysis();
            });
        });
    }

    // 폰트 선택 (<select id="doc-font">) — 선택 값 localStorage 저장
    const fontEl = document.getElementById('doc-font');
    if (fontEl) {
        const savedFont = localStorage.getItem('tohwpx_font');
        if (savedFont) {
            const valid = Array.from(fontEl.options).some(o => o.value === savedFont);
            if (valid) { fontEl.value = savedFont; state.docFont = savedFont; }
        }
        fontEl.addEventListener('change', () => {
            state.docFont = fontEl.value;
            localStorage.setItem('tohwpx_font', fontEl.value);
            updateAdvancedSettingsSummary();
        });
    }

    // 글꼴 크기 (<select id="font-size">) — 선택 값 localStorage 저장
    const fontSizeEl = document.getElementById('font-size');
    if (fontSizeEl) {
        const savedSize = localStorage.getItem('tohwpx_fontSize');
        if (savedSize) {
            const v = parseInt(savedSize, 10);
            if (!isNaN(v) && v >= 6 && v <= 36) {
                fontSizeEl.value = String(v);
                state.fontSize = v;
            }
        }
        fontSizeEl.addEventListener('change', () => {
            const v = parseInt(fontSizeEl.value, 10);
            if (!isNaN(v) && v >= 6 && v <= 36) {
                state.fontSize = v;
                localStorage.setItem('tohwpx_fontSize', String(v));
                updateAdvancedSettingsSummary();
            }
        });
    }

    // 용지 크기 선택 (<select id="paper-size">) — 선택 값 localStorage 저장
    const paperEl = document.getElementById('paper-size');
    if (paperEl) {
        const savedPaper = localStorage.getItem('tohwpx_paperSize');
        if (savedPaper) {
            const valid = Array.from(paperEl.options).some(o => o.value === savedPaper);
            if (valid) { paperEl.value = savedPaper; state.paperSize = savedPaper; }
        }
        paperEl.addEventListener('change', () => {
            state.paperSize = paperEl.value;
            localStorage.setItem('tohwpx_paperSize', paperEl.value);
            updateMarginPreview();
            updateAdvancedSettingsSummary();
        });
    }

    // 용지 방향 세그먼트(세로/가로) — .seg-btn[data-orient]
    const orientBtns = document.querySelectorAll('.seg-btn[data-orient]');
    if (orientBtns.length) {
        const savedOrient = localStorage.getItem('tohwpx_orientation');
        if (savedOrient === 'landscape') state.orientation = 'landscape';
        applyOrientationUi(state.orientation);
        orientBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                state.orientation = btn.dataset.orient === 'landscape' ? 'landscape' : 'portrait';
                applyOrientationUi(state.orientation);
                localStorage.setItem('tohwpx_orientation', state.orientation);
                updateMarginPreview();
                updateAdvancedSettingsSummary();
            });
        });
    }

    // 줄 간격 선택 (% 단위)
    const lineSpacingEl = document.getElementById('line-spacing');
    if (lineSpacingEl) {
        const savedLineSpacing = localStorage.getItem('tohwpx_lineSpacing');
        if (savedLineSpacing) {
            const v = parseInt(savedLineSpacing, 10);
            if ([130, 150, 160, 180, 200].includes(v)) {
                lineSpacingEl.value = String(v);
                state.lineSpacing = v;
            }
        }
        lineSpacingEl.addEventListener('change', () => {
            const v = parseInt(lineSpacingEl.value, 10);
            if ([130, 150, 160, 180, 200].includes(v)) {
                state.lineSpacing = v;
                localStorage.setItem('tohwpx_lineSpacing', String(v));
                updateAdvancedSettingsSummary();
            }
        });
    }

    // 가로 구분선 표시 여부 — 숨김이면 선 대신 빈 줄로 문서 흐름만 유지
    const hrDisplayBtns = document.querySelectorAll('.seg-btn[data-hr-display]');
    if (hrDisplayBtns.length) {
        const savedHrDisplay = localStorage.getItem('tohwpx_showHorizontalRules');
        state.showHorizontalRules = savedHrDisplay === 'true';
        applyHrDisplayUi(state.showHorizontalRules);
        hrDisplayBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                state.showHorizontalRules = btn.dataset.hrDisplay === 'show';
                applyHrDisplayUi(state.showHorizontalRules);
                localStorage.setItem('tohwpx_showHorizontalRules', String(state.showHorizontalRules));
                updateAdvancedSettingsSummary();
            });
        });
    }

    // 공문서 항목 들여쓰기 — 「행정업무의 운영 및 혁신에 관한 규정」의
    // 항목 기호 체계(1. 가. 1) 가) (1) (가) ① ㉮)와 2타 들여쓰기를 적용한다.
    // 기본은 끔이다. 일반 문서에도 "1."로 시작하는 줄은 흔하고, 그것을 전부
    // 공문서 항목으로 취급하면 원문보다 나빠진다.
    const govDocBtns = document.querySelectorAll('.seg-btn[data-gov-doc]');
    if (govDocBtns.length) {
        state.govDocIndent = localStorage.getItem('tohwpx_govDocIndent') === 'true';
        applyGovDocUi(state.govDocIndent);
        govDocBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                state.govDocIndent = btn.dataset.govDoc === 'on';
                applyGovDocUi(state.govDocIndent);
                localStorage.setItem('tohwpx_govDocIndent', String(state.govDocIndent));
                updateAdvancedSettingsSummary();
            });
        });
    }

    const detailSelects = [
        { id: 'style-policy', key: 'stylePolicy', store: 'tohwpx_stylePolicy', allowed: ['source', 'balanced', 'app'] },
        { id: 'paragraph-spacing', key: 'paragraphSpacing', store: 'tohwpx_paragraphSpacing', allowed: ['compact', 'normal', 'relaxed'] },
        { id: 'heading-style', key: 'headingStyle', store: 'tohwpx_headingStyle', allowed: ['compact', 'standard', 'prominent'] },
        { id: 'table-style', key: 'tableStyle', store: 'tohwpx_tableStyle', allowed: ['standard', 'plain', 'report'] },
        { id: 'link-style', key: 'linkStyle', store: 'tohwpx_linkStyle', allowed: ['blue', 'plain', 'url'] },
        { id: 'image-max-width', key: 'imageMaxWidth', store: 'tohwpx_imageMaxWidth', allowed: ['50', '75', '100'], parse: v => parseInt(v, 10) },
        { id: 'image-align', key: 'imageAlign', store: 'tohwpx_imageAlign', allowed: ['left', 'center', 'right'] },
        { id: 'page-number', key: 'pageNumber', store: 'tohwpx_pageNumber', allowed: ['none', 'center', 'right'] },
        { id: 'title-body-policy', key: 'titleBodyPolicy', store: 'tohwpx_titleBodyPolicy', allowed: ['remove', 'keep'] },
    ];
    detailSelects.forEach(cfg => {
        const el = document.getElementById(cfg.id);
        if (!el) return;
        const saved = localStorage.getItem(cfg.store);
        if (saved && cfg.allowed.includes(saved)) {
            el.value = saved;
            state[cfg.key] = cfg.parse ? cfg.parse(saved) : saved;
        }
        el.addEventListener('change', () => {
            if (!cfg.allowed.includes(el.value)) return;
            state[cfg.key] = cfg.parse ? cfg.parse(el.value) : el.value;
            localStorage.setItem(cfg.store, el.value);
            updateAdvancedSettingsSummary();
            if (cfg.key === 'titleBodyPolicy') scheduleSelectedFileIrAnalysis();
            if (cfg.key === 'stylePolicy') applyStylePolicyUi(el.value);
        });
    });
    applyStylePolicyUi();

    // 본문 서식 세그먼트 버튼 ↔ 숨김 select 동기화.
    // select가 값/state/저장의 단일 소스. 버튼은 select.value만 바꾸고 change를 디스패치한다(위 리스너가 처리).
    document.querySelectorAll('.detail-field .seg-btn[data-seg-for]').forEach(btn => {
        btn.addEventListener('click', () => {
            const sel = document.getElementById(btn.dataset.segFor);
            if (!sel || sel.value === btn.dataset.segValue) return;
            sel.value = btn.dataset.segValue;
            sel.dispatchEvent(new Event('change'));
            syncDetailSegButtons();
        });
    });
    syncDetailSegButtons();

    // 페이지 여백 입력 (mm 단위, #margin-top/bottom/left/right/header/footer)
    const marginIds = ['top', 'bottom', 'left', 'right', 'header', 'footer'];
    marginIds.forEach(side => {
        const el = document.getElementById(`margin-${side}`);
        if (!el) return;
        const syncMargin = () => {
            const val = parseFloat(el.value);
            if (isNaN(val)) {
                el.value = state.pageMargins[side];
                return;
            }
            const max = (side === 'header' || side === 'footer') ? 30 : 60;
            state.pageMargins[side] = Math.max(0, Math.min(max, val));
            el.value = state.pageMargins[side];
            updateMarginPreview();
        };
        el.addEventListener('change', syncMargin);
        el.addEventListener('input', () => {
            const val = parseFloat(el.value);
            if (!isNaN(val)) state.pageMargins[side] = val;
            updateMarginPreview();
        });
    });
    updateMarginPreview();

    const autoDownloadEl = document.getElementById('auto-download');
    if (autoDownloadEl) {
        const savedAuto = localStorage.getItem('tohwpx_autoDownload');
        if (savedAuto !== null) {
            autoDownloadEl.checked = savedAuto !== 'false';
            state.autoDownload = autoDownloadEl.checked;
        } else {
            state.autoDownload = autoDownloadEl.checked;
        }
        syncAutoDownloadUi();
        autoDownloadEl.addEventListener('change', () => {
            state.autoDownload = autoDownloadEl.checked;
            localStorage.setItem('tohwpx_autoDownload', String(autoDownloadEl.checked));
            syncAutoDownloadUi();
        });
    }

    // IR 미리보기 접기/펼치기 버튼
    const irToggle  = document.getElementById('ir-toggle');
    const irPreview = document.getElementById('ir-preview');
    if (irToggle && irPreview) {
        irToggle.addEventListener('click', () => {
            const isHidden = irPreview.hidden;
            irPreview.hidden = !isHidden;
            irToggle.textContent = isHidden ? '▼ 고급 진단: IR 미리보기 숨기기' : '▶ 고급 진단: IR 미리보기';
            irToggle.setAttribute('aria-expanded', String(isHidden));
        });
    }

    updateAdvancedSettingsSummary();
}

function updateTitlePlaceholder(titleSource = state.titleSource) {
    const titleEl = document.getElementById('doc-title');
    if (!titleEl) return;
    titleEl.placeholder = titleSource === 'custom'
        ? '문서 제목을 입력하세요'
        : '';
}

function updateTitleInputVisibility(titleSource = state.titleSource) {
    const wrap = document.querySelector('.title-input-wrap');
    const titleEl = document.getElementById('doc-title');
    const show = titleSource === 'custom';
    if (wrap) wrap.hidden = !show;
    if (titleEl) {
        titleEl.required = show;
        if (!show) {
            titleEl.value = '';
            state.customTitle = '';
        }
    }
    updateTitlePlaceholder(titleSource);
}

function applyTitleSourceUi(titleSource = state.titleSource) {
    document.querySelectorAll('.seg-btn[data-title-source]').forEach(btn => {
        const active = btn.dataset.titleSource === titleSource;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    updateTitleInputVisibility(titleSource);
}

function updateAdvancedSettingsSummary() {
    const summary = document.getElementById('advanced-settings-summary');
    if (!summary) return;
    const orientationLabel = state.orientation === 'landscape' ? '가로' : '세로';
    const styleLabel = state.stylePolicy === 'app' ? '설정 우선'
        : state.stylePolicy === 'balanced' ? '혼합'
        : '원본 우선';
    summary.textContent = `현재: ${state.docFont} · ${state.fontSize}pt · 줄 ${state.lineSpacing}% · ${state.paperSize} ${orientationLabel} · ${styleLabel}`;
}

function syncAutoDownloadUi() {
    const input = document.getElementById('auto-download');
    const control = input?.closest('.auto-download-control');
    const status = document.getElementById('auto-download-state');
    if (!input || !control || !status) return;
    const enabled = input.checked;
    control.dataset.enabled = String(enabled);
    status.textContent = enabled ? '✓ 켜짐' : '○ 꺼짐';
    input.setAttribute('aria-label', `변환 후 자동 저장 ${enabled ? '켜짐' : '꺼짐'}`);
}


// ─────────────────────────────────────────────────────────────────────────
// [변환 버튼 + Ctrl/⌘+Enter 단축키]
// ─────────────────────────────────────────────────────────────────────────
function initConvertButton() {
    const btn = document.getElementById('convert-btn');
    if (!btn) return;
    btn.addEventListener('click', triggerConvert);

    // Ctrl+Enter (Windows/Linux) / ⌘+Enter (Mac) 단축키로 변환 시작
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            triggerConvert();
        }
    });
}

/** 현재 입력 방식(파일/직접 입력)에 맞춰 변환을 시작한다 */
function triggerConvert() {
    if (state.isConverting) return;
    if (state.inputMode === 'paste') {
        runPasteConversion();
        return;
    }
    if (!state.queue.length) return;
    syncMarginInputs();
    runConversionPipeline();
}


// ─────────────────────────────────────────────────────────────────────────
// [직접 입력 모드]
//   파일 업로드 대신 텍스트(MD/HTML/TXT/CSV/JSON)를 붙여넣어 변환한다.
//   붙여넣은 텍스트를 가짜 File로 감싸 기존 큐/파이프라인(길이 1)을 그대로 재사용.
// ─────────────────────────────────────────────────────────────────────────
const PASTE_MIME = {
    md:   'text/markdown',
    html: 'text/html',
    txt:  'text/plain',
    csv:  'text/csv',
    json: 'application/json',
};
let pastePreviewTimer = null;
let pasteDraftTimer = null;
let pasteFormatLocked = false;
let applyingDetectedPasteFormat = false;
let pasteDiagnostics = [];
let pendingRichClipboardHtml = '';
let lastPasteDetection = null;
let pasteScrollSyncing = false;
const PASTE_SCROLL_SYNC_KEY = 'tohwpx_pasteScrollSync';

const PASTE_FORMAT_LABEL = Object.freeze({
    md: 'MD', html: 'HTML', txt: '일반 텍스트', csv: 'CSV/TSV', json: 'JSON',
});

/** 관리자 모드 활성 여부. URL 파라미터 또는 localStorage 저장값으로 결정. */
const ADMIN_STATE_KEY = 'tohwpx_admin';
const ADMIN_ACCESS_KEY = 'tohwpx_admin_access';
const LEGACY_LAB_STATE_KEY = 'tohwpx_lab';
const LEGACY_LAB_ACCESS_KEY = 'tohwpx_lab_access';
const ADMIN_FEATURES = [
    // ir_preanalysis → v4.9.5부터 정식 공개, ADMIN_FEATURES에서 제거
    // format_quality → v4.9.5부터 정식 공개, ADMIN_FEATURES에서 제거
    // paste_preview, html_actions → v4.10.6부터 정식 공개, ADMIN_FEATURES에서 제거
];

// ─────────────────────────────────────────────────────────────────────────
// [정식 공개 게이트]
//   ADMIN_FEATURES의 베타/실험 기능이 정식 공개 전환 전에 통과해야 할 체크리스트.
//   localStorage key: tohwpx_gate_{featureId}_{checkId} = '1' | '0'
// ─────────────────────────────────────────────────────────────────────────
const GATE_CHECKS = [
    {
        id: 'golden',
        label: 'Golden/Gate 자동 테스트',
        desc: 'node qa/gate.js 및 npm run test:golden 통과 확인',
        auto: true,
    },
    {
        id: 'hancom',
        label: '한컴 시각 확인',
        desc: '한컴 한글에서 직접 열어 렌더링·서식·그림 시각 확인',
        auto: false,
    },
    {
        id: 'regression',
        label: 'QA 회귀 시나리오',
        desc: 'qa/release-qa.md 체크리스트 전 항목 수동 확인',
        auto: false,
    },
    {
        id: 'docs',
        label: '사용자 문구 갱신',
        desc: 'FORMAT_INFO·결과 카드·changelog 사용자 항목이 서로 같은 말을 하는지 확인',
        auto: false,
    },
];

function gateCheckKey(featureId, checkId) {
    return `tohwpx_gate_${featureId}_${checkId}`;
}

function isGateCheckPassed(featureId, checkId) {
    try { return localStorage.getItem(gateCheckKey(featureId, checkId)) === '1'; } catch { return false; }
}

function setGateCheckPassed(featureId, checkId, passed) {
    try { localStorage.setItem(gateCheckKey(featureId, checkId), passed ? '1' : '0'); } catch {}
}

function isGateAllPassed(featureId) {
    return GATE_CHECKS.every(c => isGateCheckPassed(featureId, c.id));
}

function parseModeFlag(value) {
    const v = (value || '').toLowerCase();
    return v !== '0' && v !== 'off' && v !== 'false';
}

function adminFeatureKey(id) {
    return `tohwpx_feature_${id}`;
}

function isAdminFeatureEnabled(id) {
    if (!isAdminMode()) return false;
    const feature = ADMIN_FEATURES.find(item => item.id === id);
    if (!feature) return false;
    try {
        const stored = localStorage.getItem(adminFeatureKey(id));
        return stored === null ? feature.defaultOn !== false : stored === '1';
    } catch (e) {
        return feature.defaultOn !== false;
    }
}

function setAdminFeatureEnabled(id, enabled) {
    try {
        localStorage.setItem(adminFeatureKey(id), enabled ? '1' : '0');
    } catch (e) {
        // 저장이 막힌 환경에서는 현재 세션 UI만 반영된다.
    }
}

function setAdminEnabled(enabled, grantAccess = true) {
    if (enabled) {
        localStorage.setItem(ADMIN_STATE_KEY, '1');
        if (grantAccess) localStorage.setItem(ADMIN_ACCESS_KEY, '1');
        ADMIN_FEATURES.forEach(feature => {
            localStorage.setItem(adminFeatureKey(feature.id), feature.defaultOn === false ? '0' : '1');
        });
    } else {
        localStorage.removeItem(ADMIN_STATE_KEY);
        localStorage.removeItem(ADMIN_ACCESS_KEY);
        ADMIN_FEATURES.forEach(feature => localStorage.setItem(adminFeatureKey(feature.id), '0'));
    }
    localStorage.removeItem(LEGACY_LAB_STATE_KEY);
    localStorage.removeItem(LEGACY_LAB_ACCESS_KEY);
}

function migrateLegacyLabState() {
    if (localStorage.getItem(LEGACY_LAB_STATE_KEY) === '1'
        || localStorage.getItem(LEGACY_LAB_ACCESS_KEY) === '1') {
        localStorage.setItem(ADMIN_STATE_KEY, '1');
        localStorage.setItem(ADMIN_ACCESS_KEY, '1');
        localStorage.removeItem(LEGACY_LAB_STATE_KEY);
        localStorage.removeItem(LEGACY_LAB_ACCESS_KEY);
    }
}

// 순수 read여야 한다. 부수효과(setAdminEnabled)를 넣으면 호출될 때마다 기능 플래그가
// 기본값으로 리셋돼 개별 기능 토글이 즉시 되돌아간다(끄기 불가). 파라미터 반영은 initAdminParam()에서 1회만.
function isAdminMode() {
    try {
        const params = new URLSearchParams(location.search);
        if (params.has('admin')) return parseModeFlag(params.get('admin'));
        if (params.has('lab'))   return parseModeFlag(params.get('lab'));
        migrateLegacyLabState();
        return localStorage.getItem(ADMIN_STATE_KEY) === '1';
    } catch (e) {
        return false;
    }
}

// URL의 ?admin/?lab을 localStorage에 1회 반영. 이미 관리자면 개별 기능 선택을 보존한다.
function initAdminParam() {
    try {
        const params = new URLSearchParams(location.search);
        if (!params.has('admin') && !params.has('lab')) return;
        const on = parseModeFlag(params.get(params.has('admin') ? 'admin' : 'lab'));
        if (!on) { setAdminEnabled(false); return; }
        if (localStorage.getItem(ADMIN_STATE_KEY) === '1') {
            localStorage.setItem(ADMIN_ACCESS_KEY, '1');   // 접근만 보장, 기능 선택 보존
        } else {
            setAdminEnabled(true, true);                   // 첫 활성화: 기본값으로 켜기
        }
    } catch (e) { /* localStorage 차단 환경은 세션 한정 */ }
}

function canManageAdmin() {
    try {
        migrateLegacyLabState();
        return localStorage.getItem(ADMIN_ACCESS_KEY) === '1'
            || localStorage.getItem(ADMIN_STATE_KEY) === '1';
    } catch (e) {
        return false;
    }
}

function renderLabControl() {
    if (!canManageAdmin()) return '';
    const enabled = isAdminMode();
    return `
        <section class="changelog-lab-control" aria-label="관리자 모드 설정">
            <span class="changelog-lab-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" focusable="false">
                    <path d="M9 3h6M10 3v5.2l-5.2 8.5A2.8 2.8 0 0 0 7.2 21h9.6a2.8 2.8 0 0 0 2.4-4.3L14 8.2V3"/>
                    <path d="M7.4 15h9.2"/>
                </svg>
            </span>
            <div class="changelog-lab-copy">
                <div class="changelog-lab-heading">
                    <strong>관리자 모드</strong>
                    <span class="changelog-lab-status">${enabled ? '전체 사용' : '전체 사용 안함'}</span>
                </div>
                <p>관리자 전용 기능 전체를 켜거나 끕니다. 아래 개별 기능은 관리자 모드가 켜져 있을 때만 동작합니다.</p>
            </div>
            <button type="button" class="changelog-lab-toggle"
                    data-lab-toggle aria-pressed="${enabled}"
                    aria-label="관리자 모드 ${enabled ? '끄기' : '켜기'}">
                <span class="changelog-lab-toggle-track" aria-hidden="true">
                    <span class="changelog-lab-toggle-thumb"></span>
                </span>
            </button>
        </section>
    `;
}

function renderImplementedFeaturePanel() {
    if (!canManageAdmin()) return '';
    const adminOn = isAdminMode();
    return `
        <section class="changelog-implemented-panel" aria-label="현재 구현된 기능">
            <div class="changelog-experiment-head">
                <strong>현재 구현된 기능</strong>
                <span>관리자 모드 전용 베타/실험 기능</span>
            </div>
            <ul class="admin-feature-list">
                ${ADMIN_FEATURES.map(feature => {
                    const enabled = adminOn && isAdminFeatureEnabled(feature.id);
                    return `
                        <li class="admin-feature-item">
                            <div>
                                <strong>${escHtml(feature.label)} <em>${escHtml(feature.status)}</em></strong>
                                <span>${escHtml(feature.desc)}</span>
                            </div>
                            <button type="button" class="admin-feature-toggle"
                                    data-admin-feature="${escHtml(feature.id)}"
                                    aria-pressed="${enabled}"
                                    ${adminOn ? '' : 'disabled'}
                                    aria-label="${escHtml(feature.label)} ${enabled ? '끄기' : '켜기'}">
                                <span class="admin-feature-toggle-track" aria-hidden="true">
                                    <span class="admin-feature-toggle-thumb"></span>
                                </span>
                            </button>
                        </li>
                    `;
                }).join('')}
            </ul>
        </section>
    `;
}

function renderReleaseGatePanel() {
    if (!canManageAdmin() || ADMIN_FEATURES.length === 0) return '';
    const items = ADMIN_FEATURES.map(feature => {
        const allPassed = isGateAllPassed(feature.id);
        const passCount = GATE_CHECKS.filter(c => isGateCheckPassed(feature.id, c.id)).length;
        const checks = GATE_CHECKS.map(check => {
            const passed = isGateCheckPassed(feature.id, check.id);
            return `
                <li class="gate-check-item${passed ? ' gate-check-item--done' : ''}">
                    <label class="gate-check-label">
                        <input type="checkbox" class="gate-check-input"
                               data-gate-feature="${escHtml(feature.id)}"
                               data-gate-check="${escHtml(check.id)}"
                               ${passed ? 'checked' : ''}>
                        <span class="gate-check-text">
                            <b>${escHtml(check.label)}</b>
                            <span>${escHtml(check.desc)}</span>
                        </span>
                    </label>
                </li>
            `;
        }).join('');
        return `
            <li class="gate-feature-item${allPassed ? ' gate-feature-item--ready' : ''}">
                <div class="gate-feature-header">
                    <strong>${escHtml(feature.label)}</strong>
                    <span class="gate-progress${allPassed ? ' gate-progress--done' : ''}">
                        ${allPassed ? '정식 공개 가능 ✓' : `${passCount} / ${GATE_CHECKS.length} 통과`}
                    </span>
                </div>
                <ul class="gate-check-list">${checks}</ul>
                ${allPassed ? `
                    <div class="gate-ready-banner">
                        <strong>모든 기준 통과 — 정식 공개 전환 가능</strong>
                        <span>ADMIN_FEATURES에서 제거 후 changelog 사용자 항목·FORMAT_INFO·UI 문구를 함께 반영하세요.</span>
                    </div>
                ` : ''}
            </li>
        `;
    }).join('');
    return `
        <section class="changelog-gate-panel" aria-label="정식 공개 게이트">
            <div class="changelog-experiment-head">
                <strong>정식 공개 게이트</strong>
                <span>베타 → 정식 공개 전환 체크리스트</span>
            </div>
            <ul class="gate-feature-list">${items}</ul>
        </section>
    `;
}

function renderExperimentPanel() {
    return `
        <section class="changelog-experiment-panel" aria-label="추천 실험 기능">
            <div class="changelog-experiment-head">
                <strong>추천 실험 기능</strong>
                <span>아직 기본 기능으로 공개하지 않은 후보</span>
            </div>
            <ul>
                <li><b>원본 서식 우선 모드 고도화 <em>후보</em></b><span>DOCX·HTML 입력 시 원본 레이아웃을 최대한 보존하는 고충실도 변환 모드를 별도로 제공합니다.</span></li>
                <li><b>상세 구조 진단 <em>후보</em></b><span>HWPX 패키지, XML, IDRef, 링크 필드, 그림 참조 문제를 관리자용으로 더 자세히 확인합니다.</span></li>
                <li><b>결과 카드 문구 실험 <em>후보</em></b><span>성공·경고·실패 안내 문구를 비교해 사용자가 다음 행동을 더 빨리 고르게 합니다.</span></li>
            </ul>
        </section>
    `;
}

function renderAdminPanel() {
    return `${renderLabControl()}${renderImplementedFeaturePanel()}${renderReleaseGatePanel()}${renderExperimentPanel()}`;
}

function bindLabControl() {
    document.querySelector('[data-lab-toggle]')?.addEventListener('click', () => {
        try {
            const enabled = isAdminMode();
            if (enabled) setAdminEnabled(false);
            else setAdminEnabled(true);

            const url = new URL(location.href);
            url.searchParams.delete('lab');
            url.searchParams.delete('admin');
            history.replaceState(null, '', url);
            location.reload();
        } catch (e) {
            showToast('관리자 모드 설정을 저장하지 못했습니다.', 'error');
        }
    });
    document.querySelectorAll('[data-admin-feature]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.adminFeature;
            const enabled = btn.getAttribute('aria-pressed') === 'true';
            setAdminFeatureEnabled(id, !enabled);
            renderChangelogContent('admin');
        });
    });
    bindReleaseGatePanel();
}

function bindReleaseGatePanel() {
    document.querySelectorAll('.gate-check-input').forEach(input => {
        input.addEventListener('change', () => {
            const featureId = input.dataset.gateFeature;
            const checkId = input.dataset.gateCheck;
            setGateCheckPassed(featureId, checkId, input.checked);
            renderChangelogContent('admin');
        });
    });
}

function initInputMode() {
    document.querySelector('.input-mode-tabs')?.removeAttribute('hidden');

    document.getElementById('mode-upload')?.addEventListener('click', () => setInputMode('upload'));
    document.getElementById('mode-paste')?.addEventListener('click', () => setInputMode('paste'));

    // 입력 형식 선택 — 저장값 복원 + 보존/손실 안내 갱신
    const fmt = document.getElementById('paste-format');
    if (fmt) {
        const saved = localStorage.getItem('tohwpx_pasteFormat');
        if (saved && Array.from(fmt.options).some(o => o.value === saved)) fmt.value = saved;
        fmt.addEventListener('change', () => {
            localStorage.setItem('tohwpx_pasteFormat', fmt.value);
            if (!applyingDetectedPasteFormat) pasteFormatLocked = true;
            applyPasteFormatUi(fmt.value);
            updatePasteFormatHelp(fmt.value);
            if (state.inputMode === 'paste') updateFormatExpectation(fmt.value);
            updatePasteDiagnostics();
            renderPasteFormatRecommendation();
            schedulePastePreview();
            schedulePasteDraftSave();
        });
        document.querySelectorAll('.paste-format-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                fmt.value = btn.dataset.pasteFormat || 'md';
                fmt.dispatchEvent(new Event('change'));
            });
        });
        applyPasteFormatUi(fmt.value);
        updatePasteFormatHelp(fmt.value);
    }

    // 텍스트 입력 시 변환 버튼 활성/비활성
    const ta = document.getElementById('paste-input');
    ta?.addEventListener('input', () => {
        if (state.inputMode !== 'paste' || state.isConverting) return;
        updateDirectInputEditorState();
        updatePasteDiagnostics();
        const hasText = !!ta.value.trim() && !hasBlockingPasteDiagnostic();
        updateConvertButton(hasText);
        if (hasText) setProgressPanelState('ready');
        if (!pasteFormatLocked) applyPasteFormatDetection({ plainText: ta.value });
        schedulePastePreview();
        schedulePasteDraftSave();
    });
    ta?.addEventListener('paste', handleDirectInputPaste);
    ta?.addEventListener('scroll', () => syncPasteWorkbenchScroll('source'));
    ta?.addEventListener('click', updateDirectInputEditorState);
    ta?.addEventListener('keyup', updateDirectInputEditorState);
    ta?.addEventListener('keydown', handlePasteEditorKeydown);
    initPasteEditorTools();
    initPasteDraftRecovery();
    document.getElementById('paste-redetect')?.addEventListener('click', () => {
        pasteFormatLocked = false;
        pendingRichClipboardHtml = '';
        applyPasteFormatDetection({ plainText: ta?.value || '' }, true);
        schedulePasteDraftSave();
    });
    document.getElementById('refresh-paste-preview')?.addEventListener('click', () => renderPastePreview(true));
    document.getElementById('copy-paste-source')?.addEventListener('click', copyPasteSource);
    document.getElementById('copy-paste-preview')?.addEventListener('click', copyPastePreview);
    initPasteHtmlMenu();
    document.getElementById('copy-paste-html')?.addEventListener('click', copyPasteHtml);
    document.getElementById('download-paste-html')?.addEventListener('click', downloadPasteHtml);
    const scrollSync = document.getElementById('paste-scroll-sync');
    const storedScrollSync = localStorage.getItem(PASTE_SCROLL_SYNC_KEY);
    if (scrollSync) {
        scrollSync.checked = storedScrollSync !== '0';
        scrollSync.addEventListener('change', () => {
            localStorage.setItem(PASTE_SCROLL_SYNC_KEY, scrollSync.checked ? '1' : '0');
            if (scrollSync.checked) syncPasteWorkbenchScroll('source');
        });
    }
    document.getElementById('paste-preview-output')?.addEventListener('scroll', () => syncPasteWorkbenchScroll('preview'));
    document.getElementById('paste-name')?.addEventListener('input', schedulePasteDraftSave);
    updateDirectInputEditorState();
    updatePasteDiagnostics();
    renderPasteFormatRecommendation();
    renderPastePreview();
}

function utf8Bytes(value) {
    return new TextEncoder().encode(String(value || '')).byteLength;
}

function handleDirectInputPaste(event) {
    const ta = event.currentTarget;
    const plainText = event.clipboardData?.getData('text/plain') || '';
    const htmlText = event.clipboardData?.getData('text/html') || '';
    if (!plainText && !htmlText) return;
    if (htmlText && !ta.value && /<(?:p|div|table|h[1-6]|ul|ol|blockquote|pre|strong|em|a)\b/i.test(htmlText)) {
        event.preventDefault();
        ta.setRangeText(plainText, ta.selectionStart, ta.selectionEnd, 'end');
        pendingRichClipboardHtml = htmlText;
        pasteFormatLocked = false;
        lastPasteDetection = detectDirectInput({ plainText });
        renderPasteFormatRecommendation();
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function applyPasteFormatDetection(payload, force = false) {
    const text = payload?.plainText || '';
    if (!text.trim()) {
        lastPasteDetection = null;
        renderPasteFormatRecommendation();
        return;
    }
    if (pasteFormatLocked && !force) return;
    const detection = detectDirectInput(payload);
    const fmt = document.getElementById('paste-format');
    if (!fmt) return;
    const previous = fmt.value;
    lastPasteDetection = detection;
    applyingDetectedPasteFormat = true;
    fmt.value = detection.format;
    fmt.dispatchEvent(new Event('change'));
    applyingDetectedPasteFormat = false;
    pasteFormatLocked = false;
    track('direct_input_detect', {
        suggested: detection.format,
        selected: fmt.value,
        confidence: detection.confidence >= 0.9 ? 'high' : detection.confidence >= 0.7 ? 'medium' : 'low',
        changed: String(previous !== detection.format),
    });
    renderPasteFormatRecommendation();
}

function renderPasteFormatRecommendation() {
    const host = document.getElementById('paste-format-detection');
    const mode = document.getElementById('paste-detection-mode');
    const message = document.getElementById('paste-format-recommendation');
    const redetect = document.getElementById('paste-redetect');
    if (!host || !mode || !message || !redetect) return;
    host.querySelector('.paste-rich-actions')?.remove();
    host.classList.toggle('is-locked', pasteFormatLocked);
    host.classList.toggle('is-confident', !pasteFormatLocked && (lastPasteDetection?.confidence || 0) >= 0.7);
    redetect.hidden = !pasteFormatLocked;
    if (pendingRichClipboardHtml) {
        mode.textContent = '붙여넣기 확인';
        message.textContent = '웹 서식이 함께 복사되었습니다. HTML 서식을 유지할지 일반 텍스트로 사용할지 선택하세요.';
        const actions = document.createElement('span');
        actions.className = 'paste-rich-actions';
        const htmlButton = document.createElement('button');
        htmlButton.type = 'button';
        htmlButton.textContent = 'HTML 서식 사용';
        htmlButton.addEventListener('click', () => {
            const ta = document.getElementById('paste-input');
            if (!ta) return;
            ta.value = pendingRichClipboardHtml;
            pendingRichClipboardHtml = '';
            pasteFormatLocked = false;
            applyPasteFormatDetection({ plainText: ta.value, htmlText: ta.value }, true);
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const plainButton = document.createElement('button');
        plainButton.type = 'button';
        plainButton.textContent = '일반 텍스트 유지';
        plainButton.addEventListener('click', () => {
            pendingRichClipboardHtml = '';
            pasteFormatLocked = false;
            applyPasteFormatDetection({ plainText: document.getElementById('paste-input')?.value || '' }, true);
        });
        actions.append(htmlButton, plainButton);
        host.append(actions);
        return;
    }
    if (pasteFormatLocked) {
        const fmt = document.getElementById('paste-format')?.value || 'txt';
        mode.textContent = '수동 선택';
        message.textContent = `${PASTE_FORMAT_LABEL[fmt]} 형식으로 고정했습니다. 입력 내용이 바뀌어도 유지됩니다.`;
    } else if (lastPasteDetection) {
        const pct = Math.round(lastPasteDetection.confidence * 100);
        mode.textContent = '자동 적용';
        message.textContent = `${PASTE_FORMAT_LABEL[lastPasteDetection.format]} · 신뢰 ${pct}% — ${lastPasteDetection.evidence}`;
    } else {
        mode.textContent = '자동 감지';
        message.textContent = '내용을 입력하면 MD·HTML·일반 텍스트·표·JSON 중 알맞은 형식을 자동으로 적용합니다.';
    }
}

function updateDirectInputEditorState() {
    const ta = document.getElementById('paste-input');
    const lines = document.getElementById('paste-line-numbers');
    const cursor = document.getElementById('paste-cursor-status');
    const count = document.getElementById('paste-count-status');
    if (!ta) return;
    const value = ta.value || '';
    const lineCount = value.split('\n').length;
    if (lines) lines.textContent = Array.from({ length: lineCount }, (_, index) => index + 1).join('\n');
    const before = value.slice(0, ta.selectionStart || 0).split('\n');
    if (cursor) cursor.textContent = `${before.length}행 ${before.at(-1).length + 1}열`;
    const bytes = utf8Bytes(value);
    if (count) count.textContent = `${value.length.toLocaleString()}자 · ${bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`}`;
}

function syncPasteEditorLineNumbers() {
    const ta = document.getElementById('paste-input');
    const lines = document.getElementById('paste-line-numbers');
    if (ta && lines) lines.scrollTop = ta.scrollTop;
}

/** 원문과 해석 미리보기의 세로 진행률을 양방향으로 맞춘다. */
function syncPasteWorkbenchScroll(origin) {
    const source = document.getElementById('paste-input');
    const preview = document.getElementById('paste-preview-output');
    const enabled = document.getElementById('paste-scroll-sync')?.checked !== false;
    if (!source || !preview) return;
    if (origin === 'source') syncPasteEditorLineNumbers();
    if (!enabled || pasteScrollSyncing) return;

    const from = origin === 'preview' ? preview : source;
    const to = origin === 'preview' ? source : preview;
    const fromRange = from.scrollHeight - from.clientHeight;
    const toRange = to.scrollHeight - to.clientHeight;
    if (fromRange <= 1 || toRange <= 1) return;

    pasteScrollSyncing = true;
    const progress = Math.min(1, Math.max(0, from.scrollTop / fromRange));
    to.scrollTop = progress * toRange;
    if (origin === 'preview') syncPasteEditorLineNumbers();
    window.requestAnimationFrame(() => { pasteScrollSyncing = false; });
}

let lastDiagnosticSignature = '';
function updatePasteDiagnostics() {
    const ta = document.getElementById('paste-input');
    const format = document.getElementById('paste-format')?.value || 'txt';
    const host = document.getElementById('paste-diagnostics');
    if (!ta || !host) return;
    pasteDiagnostics = ta.value.trim() ? diagnoseDirectInput(ta.value, format) : [];
    host.replaceChildren();
    for (const item of pasteDiagnostics) {
        const node = document.createElement(item.line ? 'button' : 'div');
        if (item.line) node.type = 'button';
        node.className = 'paste-diagnostic';
        node.dataset.severity = item.severity;
        const badge = document.createElement('strong');
        badge.textContent = item.severity === 'error' ? '오류' : item.severity === 'warning' ? '확인' : '안내';
        const copy = document.createElement('span');
        copy.textContent = `${item.line ? `${item.line}행${item.column ? ` ${item.column}열` : ''} · ` : ''}${item.message}`;
        if (item.action) {
            const action = document.createElement('small');
            action.textContent = item.action;
            copy.append(action);
        }
        node.append(badge, copy);
        if (item.line) node.addEventListener('click', () => focusPasteLine(item.line, item.column || 1));
        host.append(node);
    }
    const signature = pasteDiagnostics.map(item => `${format}:${item.severity}:${item.code}`).join('|');
    if (signature && signature !== lastDiagnosticSignature) {
        for (const item of pasteDiagnostics) track('direct_input_diagnostic', {
            format, severity: item.severity, code: item.code,
        });
    }
    lastDiagnosticSignature = signature;
}

function hasBlockingPasteDiagnostic() {
    return pasteDiagnostics.some(item => item.severity === 'error' && !item.recoverable);
}

function focusPasteLine(line, column) {
    const ta = document.getElementById('paste-input');
    if (!ta) return;
    const rows = ta.value.split('\n');
    const start = rows.slice(0, Math.max(0, line - 1)).reduce((total, row) => total + row.length + 1, 0)
        + Math.max(0, column - 1);
    const end = Math.min(ta.value.length, start + Math.max(1, rows[line - 1]?.length || 1));
    ta.focus();
    ta.setSelectionRange(start, end);
    updateDirectInputEditorState();
}

function initPasteEditorTools() {
    const ta = document.getElementById('paste-input');
    const panel = document.getElementById('paste-find-panel');
    const toggle = document.getElementById('paste-find-toggle');
    if (!ta || !panel || !toggle) return;
    const toggleFind = open => {
        panel.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        if (open) document.getElementById('paste-find')?.focus();
    };
    toggle.addEventListener('click', () => toggleFind(panel.hidden));
    document.getElementById('paste-undo')?.addEventListener('click', () => { ta.focus(); document.execCommand('undo'); });
    document.getElementById('paste-redo')?.addEventListener('click', () => { ta.focus(); document.execCommand('redo'); });
    document.getElementById('paste-wrap')?.addEventListener('change', event => {
        ta.classList.toggle('is-wrapped', event.target.checked);
        ta.wrap = event.target.checked ? 'soft' : 'off';
    });
    ta.classList.add('is-wrapped');
    const findNext = () => {
        const needle = document.getElementById('paste-find')?.value || '';
        if (!needle) return false;
        let index = ta.value.indexOf(needle, ta.selectionEnd);
        if (index < 0) index = ta.value.indexOf(needle);
        if (index < 0) { showToast('<strong>찾는 내용이 없습니다</strong>', { timeout: 2000 }); return false; }
        ta.focus();
        ta.setSelectionRange(index, index + needle.length);
        updateDirectInputEditorState();
        return true;
    };
    document.getElementById('paste-find-next')?.addEventListener('click', findNext);
    document.getElementById('paste-replace-one')?.addEventListener('click', () => {
        const needle = document.getElementById('paste-find')?.value || '';
        const replacement = document.getElementById('paste-replace')?.value || '';
        if (!needle) return;
        if (ta.value.slice(ta.selectionStart, ta.selectionEnd) !== needle && !findNext()) return;
        ta.setRangeText(replacement, ta.selectionStart, ta.selectionEnd, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    document.getElementById('paste-replace-all')?.addEventListener('click', () => {
        const needle = document.getElementById('paste-find')?.value || '';
        const replacement = document.getElementById('paste-replace')?.value || '';
        if (!needle) return;
        const hits = ta.value.split(needle).length - 1;
        if (!hits) { showToast('<strong>찾는 내용이 없습니다</strong>', { timeout: 2000 }); return; }
        ta.value = ta.value.split(needle).join(replacement);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        showToast(`<strong>${hits}곳을 바꿨습니다</strong>`, { timeout: 2000 });
    });
    document.getElementById('paste-find')?.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); findNext(); }
        if (event.key === 'Escape') toggleFind(false);
    });
}

function handlePasteEditorKeydown(event) {
    const ta = event.currentTarget;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        document.getElementById('paste-find-toggle')?.click();
        return;
    }
    if (event.key === 'Tab') {
        event.preventDefault();
        ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

async function initPasteDraftRecovery() {
    const enabled = document.getElementById('paste-draft-enabled');
    const deleteButton = document.getElementById('paste-delete-draft');
    if (!enabled) return;
    enabled.checked = draftRecoveryEnabled();
    deleteButton.hidden = !enabled.checked;
    enabled.addEventListener('change', async () => {
        setDraftRecoveryEnabled(enabled.checked);
        deleteButton.hidden = !enabled.checked;
        track('direct_input_draft', { action: enabled.checked ? 'enable' : 'disable', size: 'none' });
        if (!enabled.checked) {
            await deleteDirectInputDraft();
            hidePasteDraftRecovery();
        } else {
            schedulePasteDraftSave();
        }
    });
    deleteButton?.addEventListener('click', async () => {
        await deleteDirectInputDraft();
        hidePasteDraftRecovery();
        track('direct_input_draft', { action: 'delete', size: 'none' });
        showToast('<strong>저장된 초안을 삭제했습니다</strong>', { timeout: 2500 });
    });
    document.getElementById('paste-discard-draft')?.addEventListener('click', async () => {
        await deleteDirectInputDraft();
        hidePasteDraftRecovery();
        track('direct_input_draft', { action: 'discard', size: 'none' });
    });
    document.getElementById('paste-restore-draft')?.addEventListener('click', restorePasteDraft);
    if (!enabled.checked) return;
    const draft = await loadDirectInputDraft();
    if (draft) showPasteDraftRecovery(draft);
}

let recoverablePasteDraft = null;
function showPasteDraftRecovery(draft) {
    recoverablePasteDraft = draft;
    const panel = document.getElementById('paste-draft-recovery');
    const message = document.getElementById('paste-draft-recovery-message');
    if (!panel || !message) return;
    const when = new Date(draft.updatedAt).toLocaleString('ko-KR');
    message.textContent = `${when}에 저장한 ${PASTE_FORMAT_LABEL[draft.format] || '텍스트'} 초안이 있습니다.`;
    panel.hidden = false;
}

function hidePasteDraftRecovery() {
    recoverablePasteDraft = null;
    const panel = document.getElementById('paste-draft-recovery');
    if (panel) panel.hidden = true;
}

function restorePasteDraft() {
    const draft = recoverablePasteDraft;
    const ta = document.getElementById('paste-input');
    const name = document.getElementById('paste-name');
    const fmt = document.getElementById('paste-format');
    if (!draft || !ta || !fmt) return;
    ta.value = draft.text;
    if (name) name.value = draft.name || '';
    pasteFormatLocked = Boolean(draft.formatLocked);
    applyingDetectedPasteFormat = !pasteFormatLocked;
    fmt.value = draft.format;
    fmt.dispatchEvent(new Event('change'));
    applyingDetectedPasteFormat = false;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    hidePasteDraftRecovery();
    track('direct_input_draft', {
        action: 'restore', size: utf8Bytes(draft.text) < 100_000 ? 'xs' : 'sm',
    });
    ta.focus();
}

function schedulePasteDraftSave() {
    window.clearTimeout(pasteDraftTimer);
    if (!draftRecoveryEnabled()) return;
    pasteDraftTimer = window.setTimeout(saveCurrentPasteDraft, 1000);
}

async function saveCurrentPasteDraft() {
    const text = document.getElementById('paste-input')?.value || '';
    const result = await saveDirectInputDraft({
        text,
        format: document.getElementById('paste-format')?.value || 'txt',
        name: document.getElementById('paste-name')?.value || '',
        formatLocked: pasteFormatLocked,
    });
    if (result.reason === 'too-large') {
        showToast('<strong>초안을 저장하지 않았습니다</strong> <span>자동복구는 2MB 이하에서만 동작합니다.</span>', { timeout: 3500 });
    }
}
// 직접 입력 미리보기(paste_preview)와 HTML 복사/다운로드(html_actions)는
// v4.10.6부터 정식 공개되어 항상 노출된다(더 이상 admin 게이트 대상 아님).

const PASTE_FORMAT_HELP = {
    md:   'ChatGPT·Claude 등 AI 채팅 답변을 그대로 붙여넣으면 제목·목록·표·강조가 모두 살아납니다.',
    html: 'HTML 소스 코드를 붙여넣으세요. 웹 화면에서 복사한 일반 텍스트는 MD·TXT를 사용하세요.',
    txt:  '회의 메모·일반 문장처럼 별도 문법이 없는 글을 안전하게 변환합니다. 빈 줄은 문단 구분으로 사용합니다.',
    csv:  '쉼표 CSV와 Excel·Google Sheets에서 복사한 탭 구분 표를 자동 인식합니다.',
    json: '유효한 JSON 또는 To HWPX IR 구조를 입력하세요.',
};
const PASTE_FORMAT_PLACEHOLDER = {
    md:   'ChatGPT·Claude 등 AI 답변을 그대로 붙여넣거나, # 제목 / - 목록 / **굵게** 형식으로 입력하세요.',
    html: '<h1>제목</h1><p>본문</p> 형식의 HTML 소스 코드를 붙여넣으세요.',
    txt:  '여기에 텍스트를 붙여넣으세요. 빈 줄이 문단 구분이 됩니다.',
    csv:  '쉼표(,) CSV 또는 Excel·Google Sheets에서 복사한 표를 붙여넣으세요.',
    json: '유효한 JSON 데이터를 붙여넣으세요.',
};

function updatePasteFormatHelp(ext) {
    const help = document.getElementById('paste-format-help');
    if (help) help.textContent = PASTE_FORMAT_HELP[ext] || '';
    const ta = document.getElementById('paste-input');
    if (ta) ta.placeholder = PASTE_FORMAT_PLACEHOLDER[ext] || '여기에 내용을 붙여넣으세요.';
}

function applyPasteFormatUi(ext) {
    document.querySelectorAll('.paste-format-btn').forEach(btn => {
        const active = btn.dataset.pasteFormat === ext;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}

/** 입력 방식 전환 (파일 ↔ 직접 입력). 전환 시 진행 중 입력은 초기화한다. */
function setInputMode(mode) {
    if (mode !== 'upload' && mode !== 'paste') return;
    if (mode === state.inputMode) return;
    if (state.isConverting) return;   // 변환 중에는 전환 금지

    state.inputMode = mode;

    const upload = document.getElementById('upload-mode');
    const paste  = document.getElementById('paste-mode');
    if (upload) upload.hidden = mode !== 'upload';
    if (paste)  paste.hidden  = mode !== 'paste';

    const tabU = document.getElementById('mode-upload');
    const tabP = document.getElementById('mode-paste');
    tabU?.classList.toggle('is-active', mode === 'upload');
    tabP?.classList.toggle('is-active', mode === 'paste');
    tabU?.setAttribute('aria-selected', String(mode === 'upload'));
    tabP?.setAttribute('aria-selected', String(mode === 'paste'));

    // 공통 초기화(큐·결과·업로드 UI). clearSelectedFile은 inputMode를 바꾸지 않는다.
    clearSelectedFile();

    if (mode === 'paste') {
        goWorkspace('settings');   // 위 초기화가 첫 화면으로 보내므로 입력 화면으로 되돌린다
        track('direct_input_open', {});
        const ta  = document.getElementById('paste-input');
        const fmt = document.getElementById('paste-format');
        if (fmt) updateFormatExpectation(fmt.value);   // 선택 형식의 보존/손실 안내 표시
        const hasText = !!ta?.value.trim();
        updateConvertButton(hasText);
        if (hasText) setProgressPanelState('ready');
        ta?.focus();
        renderPastePreview();
    }
}

function schedulePastePreview() {
    window.clearTimeout(pastePreviewTimer);
    const text = document.getElementById('paste-input')?.value || '';
    const refresh = document.getElementById('refresh-paste-preview');
    if (utf8Bytes(text) > DIRECT_INPUT_LIMITS.previewAutoBytes) {
        if (refresh) refresh.hidden = false;
        const status = document.getElementById('paste-preview-status');
        if (status) status.textContent = '큰 문서입니다 · 미리보기 갱신을 눌러 확인하세요.';
        return;
    }
    if (refresh) refresh.hidden = true;
    pastePreviewTimer = window.setTimeout(renderPastePreview, 220);
}

function getPastePreviewIr(text, ext) {
    const parserMap = {
        md: parseMd,
        html: parseHtml,
        txt: parseTxt,
        csv: parseCsv,
        json: parseJson,
    };
    const parser = parserMap[ext] || parseTxt;
    const ir = parser(text, state.docType || 'plain');
    const baseName = sanitizeBaseName(document.getElementById('paste-name')?.value) || '문서';
    const file = new File([text], `${baseName}.${ext}`, { type: PASTE_MIME[ext] || 'text/plain' });
    applyDocumentTitlePolicy(ir, file, state.customTitle, state.titleSource, state.titleBodyPolicy);
    return ir;
}

function summarizeIr(ir) {
    const blocks = Array.isArray(ir?.blocks) ? ir.blocks : [];
    const count = type => blocks.filter(block => block?.type === type).length;
    return [
        `제목 ${ir?.title ? '1' : '0'}`,
        `문단 ${count('para')}`,
        `목록 ${count('list')}`,
        `표 ${count('table')}`,
        `그림 ${count('image') + count('image-source')}`,
    ].join(' · ');
}

function renderPastePreview(force = false) {
    const output = document.getElementById('paste-preview-output');
    const status = document.getElementById('paste-preview-status');
    const ta = document.getElementById('paste-input');
    if (!output || !ta) return;
    const text = ta.value || '';
    if (!text.trim()) {
        output.innerHTML = '<p class="paste-preview-empty">아직 입력된 내용이 없습니다.</p>';
        if (status) status.textContent = '입력하면 해석 결과가 표시됩니다.';
        return;
    }
    if (!force && utf8Bytes(text) > DIRECT_INPUT_LIMITS.previewAutoBytes) {
        const refresh = document.getElementById('refresh-paste-preview');
        if (refresh) refresh.hidden = false;
        if (status) status.textContent = '큰 문서입니다 · 미리보기 갱신을 눌러 확인하세요.';
        return;
    }
    try {
        const ext = document.getElementById('paste-format')?.value || 'md';
        const ir = getPastePreviewIr(text, ext);
        const blocks = Array.isArray(ir.blocks) ? ir.blocks.slice(0, 200) : [];
        const truncated = Array.isArray(ir.blocks) && ir.blocks.length > blocks.length;
        // eslint-disable-next-line no-unsanitized/property -- escHtml(ir.title) and irBlocksToHtml() apply escHtml() to all user content
        output.innerHTML = `
            <div class="paste-preview-doc">
                ${ir.title && ir.title.trim() ? `<h4>${irHeadingToHtml(ir.title.trim(), titleScriptRuns(ir))}</h4>` : ''}
                ${irBlocksToHtml(blocks) || '<p class="paste-preview-empty">표시할 본문이 없습니다.</p>'}
                ${truncated ? `<p class="paste-preview-empty">미리보기는 처음 200개 블록만 표시합니다. HWPX에는 전체 내용이 변환됩니다.</p>` : ''}
            </div>
        `;
        if (status) status.textContent = `${ext.toUpperCase()} 해석 완료 · ${summarizeIr(ir)}${truncated ? ' · 200개 블록까지 표시' : ''}`;
        syncPasteWorkbenchScroll('source');
    } catch (err) {
        output.innerHTML = `
            <div class="paste-preview-error">
                <strong>미리보기를 만들 수 없습니다.</strong>
                <span>${escHtml(err.message || '입력 형식을 확인해 주세요.')}</span>
            </div>
        `;
        if (status) status.textContent = '입력 형식 확인 필요';
    }
}

async function copyTextToClipboard(text, successMessage) {
    const value = String(text || '');
    if (!value.trim()) {
        showToast('<strong>복사할 내용이 없습니다</strong>', { timeout: 2500 });
        return;
    }
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
        } else {
            const ta = document.createElement('textarea');
            ta.value = value;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.left = '-9999px';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        showToast(`<strong>${escHtml(successMessage)}</strong>`, { timeout: 2500 });
    } catch (e) {
        showToast('<strong>복사하지 못했습니다</strong> <span>브라우저 권한을 확인해 주세요.</span>', { timeout: 3500 });
    }
}

function copyPasteSource() {
    copyTextToClipboard(document.getElementById('paste-input')?.value || '', '원문을 복사했습니다');
}

function copyPastePreview() {
    const text = document.getElementById('paste-preview-output')?.innerText || '';
    copyTextToClipboard(text, '미리보기 내용을 복사했습니다');
}

function getPastePreviewHtml() {
    const doc = document.querySelector('#paste-preview-output .paste-preview-doc');
    return doc?.innerHTML || '';
}

function closePasteHtmlMenu() {
    const menu = document.getElementById('paste-html-menu');
    const btn = document.getElementById('paste-html-action');
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
}

function initPasteHtmlMenu() {
    const btn = document.getElementById('paste-html-action');
    const menu = document.getElementById('paste-html-menu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const open = menu.hidden;
        menu.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('click', (e) => {
        if (!menu.hidden && !menu.contains(e.target) && e.target !== btn) closePasteHtmlMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closePasteHtmlMenu();
    });
}

function copyPasteHtml() {
    const html = getPastePreviewHtml();
    closePasteHtmlMenu();
    copyTextToClipboard(html, '미리보기 HTML을 복사했습니다');
}

function downloadPasteHtml() {
    const html = getPastePreviewHtml();
    closePasteHtmlMenu();
    if (!html.trim()) {
        showToast('<strong>다운로드할 HTML이 없습니다</strong>', { timeout: 2500 });
        return;
    }
    const title = sanitizeBaseName(document.getElementById('paste-name')?.value)
        || sanitizeBaseName(document.getElementById('doc-title')?.value)
        || 'preview';
    const doc = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'">
  <title>${escHtml(title)}</title>
</head>
<body>
${html}
</body>
</html>
`;
    const blob = new Blob([doc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    triggerFileDownload(url, `${title}-preview.html`, 'text/html;charset=utf-8');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showToast('<strong>HTML 다운로드를 시작했습니다</strong>', { timeout: 2500 });
}

/** 직접 입력 텍스트를 가짜 File로 감싸 단일 변환을 실행 */
function runPasteConversion() {
    if (state.isConverting) return;
    const ta = document.getElementById('paste-input');
    const text = ta ? ta.value : '';
    if (!text.trim()) {
        showToast('<strong>입력 내용이 비어 있습니다</strong> <span>변환할 내용을 입력해 주세요.</span>', { timeout: 4000 });
        ta?.focus();
        return;
    }
    updatePasteDiagnostics();
    if (hasBlockingPasteDiagnostic()) {
        showToast('<strong>입력 오류를 먼저 확인해 주세요</strong> <span>오류 안내를 누르면 해당 위치로 이동합니다.</span>', { timeout: 4500 });
        document.querySelector('.paste-diagnostic[data-severity="error"]')?.focus();
        return;
    }
    const ext  = document.getElementById('paste-format')?.value || 'md';
    const mime = PASTE_MIME[ext] || 'text/plain';
    const baseName = sanitizeBaseName(document.getElementById('paste-name')?.value) || '문서';
    // 붙여넣은 텍스트를 가짜 File로 감싸면 fileToIR이 확장자로 형식을 인식한다
    const file = new File([text], `${baseName}.${ext}`, { type: mime });

    syncMarginInputs();
    revokeAllQueueUrls();   // 재변환 시 이전 결과 URL 정리(큐 교체 전)
    state.file = file;
    state.queue = [{
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        file, ext,
        status: 'pending', blob: null, url: null, fileName: null, validation: null, error: null,
            previewIr: null, previewIrSignature: '', previewIrStatus: 'idle', previewIrError: null,
            rawIr: null, rawIrSignature: '', analysisPromise: null, analysisPromiseSignature: '',
    }];
    runConversionPipeline();
}

/** 문서명 입력값에서 경로/제어문자·끝 확장자를 제거해 안전한 베이스 이름으로 */
function sanitizeBaseName(raw) {
    return String(raw || '')
        .replace(/[\\/:*?"<>|]/g, '')   // 경로 금지 문자(공백·하이픈 유지)
        .replace(/\.(hwpx|md|html?|txt|csv|json|ipynb|docx|odt|rtf|xlsx?|hwp|epub)$/i, '')  // 끝 확장자 제거
        .trim()
        .slice(0, 100);
}

function initKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        const ae = document.activeElement;
        const typing = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
        if ((e.key === '?' || (e.shiftKey && e.key === '/')) && !typing) {
            e.preventDefault();
            showShortcuts();
            return;
        }

        // Shift + D — 다크/라이트 테마 전환.
        // (Ctrl/⌘ + D 브라우저 즐겨찾기와 겹치지 않게 다른 수정자는 모두 제외)
        if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
            && e.key.toLowerCase() === 'd' && !typing) {
            e.preventDefault();
            toggleTheme();
            return;
        }

        if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o')) return;
        const modalOpen = !!document.querySelector('.modal-overlay.open');
        if (modalOpen) return;
        if (typing) return;
        e.preventDefault();
        openFilePicker();
    });
}

/** 변환 버튼 활성/비활성 상태 및 텍스트 변경 */
function updateConvertButton(enabled) {
    const btn = document.getElementById('convert-btn');
    if (!btn) return;

    // 비활성 → 활성으로 넘어가는 그 순간에만 한 번 튕긴다.
    // 파일을 고른 직후가 이 화면에서 가장 중요한 전환 지점이라, 시선을
    // 옵션 더미에서 실행 버튼으로 옮겨준다. 이미 활성인 상태에서 라벨만
    // 바뀔 때(파일 개수 변경 등)는 튕기지 않는다 — 반복되면 잡음이 된다.
    const becameReady = enabled && btn.disabled;
    btn.disabled = !enabled;

    // 파일을 골랐으면 도구를 쓸 줄 아는 것이므로 첫 방문 안내점을 거둔다.
    if (becameReady) clearOnboardingNudge();

    // 변환이 도는 동안은 버튼이 정지 상태가 아니라는 것을 계속 알린다.
    // 진행 막대만 움직이면 "숫자가 올라간다"로만 읽힌다.
    btn.classList.toggle('is-converting', !!state.isConverting);
    if (becameReady && !prefersReducedMotion()) {
        btn.classList.remove('is-ready');
        void btn.offsetWidth;                 // 애니메이션 재시작을 위한 리플로우
        btn.classList.add('is-ready');
    } else if (!enabled) {
        btn.classList.remove('is-ready');
    }
    const n = state.queue.length;
    const before = document.getElementById('preview-before-btn');
    if (before) before.hidden = !(enabled && state.inputMode === 'upload' && n === 1);
    let label;
    if (state.inputMode === 'paste') {
        label = !enabled
            ? (state.isConverting ? '변환 중…' : '내용을 입력하세요')
            : '이 설정으로 HWPX 만들기';
    } else {
        label = !enabled
            ? (state.isConverting ? '변환 중…' : '파일을 먼저 선택하세요')
            : (n > 1 ? `이 설정으로 ${n}개 HWPX 만들기` : '이 설정으로 HWPX 만들기');
    }
    const textEl = btn.querySelector('.btn-convert-text');
    if (textEl) textEl.textContent = label;
    else btn.textContent = label;
}

/** 최근 작업/프리셋에 저장 가능한 변환 설정만 반환한다. 문서 내용은 포함하지 않는다. */
function collectWorkspaceOptions() {
    return {
        docType: state.docType,
        // 사용자 입력 제목 자체는 저장하지 않는다. custom은 안전한 기본값으로 복원한다.
        titleSource: state.titleSource === 'custom' ? 'heading' : state.titleSource,
        docFont: state.docFont,
        fontSize: state.fontSize,
        paperSize: state.paperSize,
        orientation: state.orientation,
        lineSpacing: state.lineSpacing,
        showHorizontalRules: state.showHorizontalRules,
        govDocIndent: state.govDocIndent,
        paragraphSpacing: state.paragraphSpacing,
        headingStyle: state.headingStyle,
        tableStyle: state.tableStyle,
        linkStyle: state.linkStyle,
        imageMaxWidth: state.imageMaxWidth,
        imageAlign: state.imageAlign,
        pageNumber: state.pageNumber,
        titleBodyPolicy: state.titleBodyPolicy,
        stylePolicy: state.stylePolicy,
        pageMargins: { ...state.pageMargins },
        autoDownload: state.autoDownload,
    };
}

/**
 * 빠른 설정 — 글자 크기·줄 간격·쪽 번호·제목·표·공문서 들여쓰기를 한 번에 바꾼다.
 * 글꼴·용지·여백은 기관마다 달라 건드리지 않는다.
 */
const STYLE_PRESETS = {
    general:  { note: '12pt · 줄 160% · 쪽 번호 없음', options: { fontSize: 12, lineSpacing: 160, headingStyle: 'standard', tableStyle: 'standard', pageNumber: 'none', govDocIndent: false } },
    report:   { note: '14pt · 줄 160% · 큰 제목 · 표 머리행 음영 · 쪽 번호 가운데', options: { fontSize: 14, lineSpacing: 160, headingStyle: 'prominent', tableStyle: 'report', pageNumber: 'center', govDocIndent: false } },
    official: { note: '12pt · 줄 160% · 1. 가. 1) 항목 들여쓰기', options: { fontSize: 12, lineSpacing: 160, headingStyle: 'standard', tableStyle: 'standard', pageNumber: 'none', govDocIndent: true } },
};

/** 현재 설정과 정확히 같은 빠른 설정만 눌린 상태로 보인다. */
function syncStylePresetUi() {
    let active = '';
    for (const [name, preset] of Object.entries(STYLE_PRESETS)) {
        if (Object.entries(preset.options).every(([key, value]) => String(state[key]) === String(value))) active = name;
    }
    document.querySelectorAll('[data-style-preset]').forEach(btn => {
        const on = btn.dataset.stylePreset === active;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', String(on));
    });
    const note = document.getElementById('style-preset-note');
    const text = active ? STYLE_PRESETS[active].note : '직접 바꾼 설정';
    if (note && note.textContent !== text) note.textContent = text;
}

function initStylePresets() {
    document.querySelectorAll('[data-style-preset]').forEach(btn => btn.addEventListener('click', () => {
        applyWorkspaceOptions(STYLE_PRESETS[btn.dataset.stylePreset].options);
        syncStylePresetUi();
    }));
    // 개별 설정이 바뀌면 눌림 표시도 따라간다.
    const panel = document.querySelector('.options-panel');
    for (const type of ['change', 'click']) panel?.addEventListener(type, () => queueMicrotask(syncStylePresetUi));
    syncStylePresetUi();
}

const TEMPLATE_HINT = 'HWPX 양식의 글꼴·크기·줄 간격·용지·여백·표 머리행 색을 그대로 씁니다. 파일은 서버로 보내지 않습니다.';

/** 양식 HWPX의 글꼴·크기·줄 간격·용지·여백·표 머리행 색을 설정에 옮긴다. 파일은 이 화면에서만 읽는다. */
function initTemplateImport() {
    const button = document.getElementById('template-import-btn');
    const input = document.getElementById('template-file');
    if (!button || !input) return;
    button.addEventListener('click', () => { input.value = ''; input.click(); });
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        const note = document.getElementById('template-import-note');
        try {
            if (file.size > 50 * 1024 * 1024) throw new Error('양식 파일은 50MB까지 읽습니다.');
            const { readTemplateStyle } = await import('./template.js');
            const style = await readTemplateStyle(file);
            // 목록에 없는 글꼴·크기·줄 간격은 이번 화면에서만 쓸 수 있게 추가한다.
            for (const [id, value, label] of [['doc-font', style.fontName, style.fontName],
                ['font-size', style.fontSize, `${style.fontSize}pt`], ['line-spacing', style.lineSpacing, `${style.lineSpacing}%`]]) {
                const select = document.getElementById(id);
                if (value == null || !select || Array.from(select.options).some(option => option.value === String(value))) continue;
                select.add(new Option(`${label} (양식)`, String(value)));
            }
            applyWorkspaceOptions({ docFont: style.fontName, fontSize: style.fontSize, lineSpacing: style.lineSpacing,
                paperSize: style.paperSize, orientation: style.orientation });
            if (style.marginsMm) {
                for (const [side, value] of Object.entries(style.marginsMm)) {
                    const el = document.getElementById(`margin-${side}`);
                    if (el) el.value = value;
                }
                syncMarginInputs();
            }
            state.templateHeaderBg = style.tableHeaderBg;
            syncStylePresetUi();
            const got = [style.fontName, style.fontSize && `${style.fontSize}pt`, style.lineSpacing && `줄 ${style.lineSpacing}%`,
                style.paperSize && `${style.paperSize} ${style.orientation === 'landscape' ? '가로' : '세로'}`,
                style.marginsMm && '여백', style.tableHeaderBg && '표 머리행 색'].filter(Boolean);
            const lost = [!style.paperSize && '용지 크기', !style.marginsMm && '여백', !style.fontName && '글꼴'].filter(Boolean);
            if (note) note.textContent = `${file.name}에서 가져옴: ${got.join(' · ')}${lost.length ? ` / 가져오지 못함: ${lost.join(' · ')}` : ''}`;
        } catch (error) {
            if (note) note.textContent = `양식을 읽지 못했습니다. ${error.message}`;
        }
    });
}

/** 저장된 설정을 기존 컨트롤 계약과 localStorage 키를 통해 복원한다. */
function applyWorkspaceOptions(options = {}) {
    const setSelect = (id, value) => {
        const el = document.getElementById(id);
        if (!el || value == null || !Array.from(el.options).some(option => option.value === String(value))) return;
        el.value = String(value);
        el.dispatchEvent(new Event('change'));
    };
    setSelect('doc-font', options.docFont);
    setSelect('font-size', options.fontSize);
    setSelect('paper-size', options.paperSize);
    setSelect('line-spacing', options.lineSpacing);
    setSelect('style-policy', options.stylePolicy);
    setSelect('paragraph-spacing', options.paragraphSpacing);
    setSelect('heading-style', options.headingStyle);
    setSelect('table-style', options.tableStyle);
    setSelect('link-style', options.linkStyle);
    setSelect('image-max-width', options.imageMaxWidth);
    setSelect('image-align', options.imageAlign);
    setSelect('page-number', options.pageNumber);
    setSelect('title-body-policy', options.titleBodyPolicy);

    if (['portrait', 'landscape'].includes(options.orientation)) {
        state.orientation = options.orientation;
        localStorage.setItem('tohwpx_orientation', state.orientation);
        applyOrientationUi(state.orientation);
    }
    if (typeof options.showHorizontalRules === 'boolean') {
        state.showHorizontalRules = options.showHorizontalRules;
        localStorage.setItem('tohwpx_showHorizontalRules', String(state.showHorizontalRules));
        applyHrDisplayUi(state.showHorizontalRules);
    }
    if (typeof options.govDocIndent === 'boolean') {
        state.govDocIndent = options.govDocIndent;
        localStorage.setItem('tohwpx_govDocIndent', String(state.govDocIndent));
        applyGovDocUi(state.govDocIndent);
    }
    if (['plain', 'titleblock', 'cover-unit', 'cover-annual'].includes(options.docType)) {
        const radio = document.querySelector(`input[name="doc-type"][value="${options.docType}"]`);
        if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change')); }
    }
    if (['heading', 'filename', 'custom'].includes(options.titleSource)) {
        state.titleSource = options.titleSource;
        applyTitleSourceUi(state.titleSource);
    }
    if (options.pageMargins && typeof options.pageMargins === 'object') {
        for (const side of ['top', 'bottom', 'left', 'right', 'header', 'footer']) {
            const value = Number(options.pageMargins[side]);
            if (!Number.isFinite(value)) continue;
            const max = (side === 'header' || side === 'footer') ? 30 : 60;
            state.pageMargins[side] = Math.max(0, Math.min(max, value));
        }
        syncMarginInputs();
        updateMarginPreview();
    }
    if (typeof options.autoDownload === 'boolean') {
        const input = document.getElementById('auto-download');
        if (input) { input.checked = options.autoDownload; input.dispatchEvent(new Event('change')); }
    }
    syncDetailSegButtons();
    updateAdvancedSettingsSummary();
}


// ─────────────────────────────────────────────────────────────────────────
// [핵심: 7단계 변환 파이프라인 실행]
//   비동기(async) 함수 — 각 단계가 순차적으로 실행되며 UI에 진행 상태 표시
// ─────────────────────────────────────────────────────────────────────────
async function runConversionPipeline() {
    if (!state.queue.length || state.isConverting) return;

    const workspaceStartedAt = Date.now();
    state.isConverting = true;
    workspaceRunStarted();
    setProgressPanelState('converting');
    hideResult();
    hideAlert();
    updateConvertButton(false);
    revokeAllQueueUrls();          // 이전 변환 결과 URL 정리
    renderQueueList();             // 변환 중에는 제거/비우기 버튼 숨김
    resetProgressEta();            // 진행률 기준 남은 시간 추정 초기화

    // 변환 시작 시 진행 패널이 보이도록 스크롤
    document.querySelector('.progress-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    const total = state.queue.length;
    const batch = total > 1;
    const outputFontName = await resolveOutputFontName(state.docFont);
    let okCount = 0, warnCount = 0, errCount = 0;

    // 큐를 순차 처리 — 실패해도 다음 파일을 계속 변환(부분 성공 허용)
    for (let i = 0; i < total; i++) {
        const item = state.queue[i];
        item.status = 'converting';
        if (batch) renderQueueList();
        resetPipeline();

        const prefix = batch ? `(${i + 1}/${total}) ${item.file.name} · ` : '';
        const _t0 = Date.now();
        track('conversion_start', {
            format:   item.ext,
            font:     state.docFont,
            paper:    `${state.paperSize}_${state.orientation}`,
            style:    state.stylePolicy,
            doc_type: state.docType,
            heading:  state.headingStyle,
            table:    state.tableStyle,
            input:    state.inputMode,
        });
        try {
            const res = await convertOneFile(item.file, prefix, outputFontName);
            item.blob = res.blob;
            item.fileName = res.fileName;
            item.validation = res.validation;
            item.url = URL.createObjectURL(res.blob);
            item.status = res.validation.pass ? 'done' : 'warn';
            if (res.validation.pass) okCount++; else warnCount++;
            const _sz = item.file.size;
            track('conversion_success', {
                format: item.ext,
                valid: String(res.validation.pass),
                dur_s: String(Math.round((Date.now() - _t0) / 1000)),
                size: _sz < 100_000 ? 'xs' : _sz < 1_000_000 ? 'sm' : 'lg',
            });
        } catch (err) {
            item.status = 'error';
            item.error = err;
            errCount++;
            console.error('[To HWPX] 변환 오류:', item.file.name, err);
            const _stage = err.message.startsWith('파일 파싱') ? 'parse'
                : err.message.startsWith('HWPX 생성') ? 'build' : 'other';
            track('conversion_fail', { format: item.ext, stage: _stage });
        }
        if (batch) renderQueueList();
    }

    setProgress(100);
    renderWorkspaceRunSummary({
        total,
        ok: okCount,
        warn: warnCount,
        error: errCount,
        durationMs: Date.now() - workspaceStartedAt,
        outputBytes: state.queue.reduce((sum, item) => sum + (item.blob?.size || 0), 0),
    });

    if (!batch) {
        // ── 단일 파일: 기존 동작 유지(결과 카드 1개 + 자동 다운로드) ──
        const item = state.queue[0];
        if (item.status === 'error') {
            setProgressPanelState('error');
            setStatusText('실패');
            showFailureResult(item.error);
            const failure = classifyConversionError(item.error, item.ext);
            showAlert(`${failure.title}\n다음 행동: ${failure.action}`);
        } else {
            state.file = item.file;
            state.hwpxBlob = item.blob;
            state.downloadUrl = item.url;   // 미리보기 fallback 등 단일 참조 호환
            setProgressPanelState(item.validation.pass ? 'success' : 'warning');
            setStatusText('완료!');
            showResult({ url: item.url, fileName: item.fileName, size: item.blob.size, validation: item.validation });
            // 외부 서버에 이미지 요청이 발생한 경우 투명성 안내
            const extImgCount = state.ir?.externalImageCount || 0;
            if (extImgCount > 0) {
                showToast(
                    `🌐 외부 이미지 ${escHtml(String(extImgCount))}개를 원격 서버에서 불러왔습니다. 해당 서버에 접속자 IP가 노출되었습니다.`,
                    { timeout: 7000 }
                );
            }
            if (state.autoDownload && item.validation.pass) {
                triggerDownload(item.url, item.fileName);
                markDownloaded([item]);
                setStatusText('완료! 다운로드를 시작했습니다.');
            } else if (!item.validation.pass) {
                setStatusText('완료했지만 구조 경고가 있어 자동 다운로드를 중지했습니다.');
            }
        }
    } else {
        // ── 배치: 파일별 결과 목록 + 전체 ZIP ──
        const anyOk = (okCount + warnCount) > 0;
        setProgressPanelState(!anyOk ? 'error' : (warnCount || errCount ? 'warning' : 'success'));
        setStatusText(`완료 — 성공 ${okCount} · 경고 ${warnCount} · 실패 ${errCount}`);
        showBatchResults({ okCount, warnCount, errCount, total });
        // 배치는 N회 자동 다운로드 대신 ZIP 1회만 자동 다운로드(자동 다운로드 켜진 경우)
        if (state.autoDownload && anyOk && warnCount === 0) {
            await downloadAllAsZip();
        }
    }

    state.isConverting = false;
    updateConvertButton(state.queue.length > 0);
    renderQueueList();   // 변환 종료 후 목록 갱신(편집 버튼 복귀)
    const workspaceSummary = {
        total: state.queue.length,
        ok: state.queue.filter(item => item.status === 'done').length,
        warn: state.queue.filter(item => item.status === 'warn').length,
        error: state.queue.filter(item => item.status === 'error').length,
        durationMs: Date.now() - workspaceStartedAt,
        outputBytes: state.queue.reduce((sum, item) => sum + (item.blob?.size || 0), 0),
    };
    workspaceRunCompleted({
        files: state.queue.map(item => ({
            name: item.file?.name || '',
            ext: item.ext || '',
            size: item.file?.size || 0,
            status: item.status,
            outputName: item.fileName || '',
            audit: item.validation?.pass ? '패키지 구조 통과' : (item.error ? classifyConversionError(item.error, item.ext).category : '구조 확인 필요'),
        })),
        summary: workspaceSummary,
        options: collectWorkspaceOptions(),
    }).catch(error => console.warn('[최근 작업 저장]', error));
}

/**
 * 파일 1개를 7단계 파이프라인으로 변환하고 결과를 반환한다.
 * 진행 표시는 "현재 파일" 기준으로 갱신(배치에선 statusPrefix로 "(i/n) 파일명" 표기).
 * @param {File} file
 * @param {string} statusPrefix
 * @param {string} outputFontName 현재 PC 등록명으로 해석한 실제 HWPX 글꼴명
 * @returns {Promise<{blob: Blob, fileName: string, validation: object}>}
 */
async function convertOneFile(file, statusPrefix = '', outputFontName = state.docFont) {
    const st = (msg) => setStatusText(statusPrefix + msg);
    state.file = file;
    state.ir = null;
    state.hwpxBlob = null;

    // ═══ 1단계: Ingest (파일 읽기 준비) ═══
    setStepState('ingest', 'active');
    setProgress(8);
    await tick();  // UI 업데이트를 위한 이벤트 루프 양보
    setStepState('ingest', 'done');

    // ═══ 2단계: Normalize (포맷 파서로 IR 변환) ═══
    setStepState('normalize', 'active');
    setProgress(25);
    st('파일을 분석하는 중...');

    let ir;
    try {
        ir = await getPreparedIrForFile(file);
    } catch (e) {
        throw Object.assign(new Error('파일 파싱 실패: ' + e.message), { code: e.code });
    }

    // 공문서 항목 들여쓰기 — 파싱 뒤, 렌더 전에 IR에 깊이를 표시한다.
    // 파서는 원본 문법만 해석하고 이 규칙은 포맷과 무관하므로 공통 IR 단계에서
    // 적용한다(MD·HWP·PDF 어느 입력이든 같게 동작한다).
    if (state.queue.length === 1) {
        if (state.docSummary) ir.summary = state.docSummary;
        if (state.docKeywords) ir.keywords = state.docKeywords;
    }
    if (state.templateHeaderBg) {
        const { applyTableHeaderBg } = await import('./template.js');
        applyTableHeaderBg(ir, state.templateHeaderBg);
    }

    state.govDocReport = null;
    if (state.govDocIndent) {
        try {
            const { applyGovDocStructure } = await import('./gov-doc.js');
            state.govDocReport = applyGovDocStructure(ir).report;
        } catch (err) {
            console.error('[공문서 구조]', err);
            // 이 기능이 실패해도 변환 자체는 계속한다 — 보조 기능이다.
        }
    }

    state.ir = ir;

    // [보안] IR 미리보기는 textContent로만 표시 (innerHTML 사용 금지)
    updateIrPreview(ir);
    setStepState('normalize', 'done');
    setProgress(42);

    // ═══ 3단계: Generate (HWPX 생성) ═══
    setStepState('generate', 'active');
    setProgress(58);
    st('HWPX 파일을 생성하는 중...');
    await tick();

    let hwpxBlob;
    const buildOptions = effectiveBuildOptionsForFile(file);

    // [코어 동등성 게이트용] 이번 렌더에 실제로 쓰인 IR과 옵션을 그대로 남긴다.
    // qa/core-parity-gate.js가 이 값을 Node 코어에 그대로 넣어 웹앱과 같은
    // HWPX가 나오는지 검사한다. 옵션을 게이트에서 손으로 다시 적으면 그 순간
    // 비교가 무의미해지므로 반드시 여기서 꺼내 간다.
    window.__tohwpxDebug = window.__tohwpxDebug || {};
    window.__tohwpxDebug.lastRender = {
        ir,
        options: {
            fontName: outputFontName,
            fontSize: state.fontSize,
            marginsMm: state.pageMargins,
            paperSize: state.paperSize,
            orientation: state.orientation,
            lineSpacingPercent: state.lineSpacing,
            options: { ...buildOptions },
        },
    };

    try {
        hwpxBlob = await buildHwpx(ir, outputFontName, state.fontSize, state.pageMargins, state.paperSize, (pct) => {
            setProgress(58 + (pct * 0.14)); // 58% ~ 72%
            st(`HWPX 파일을 압축하는 중... ${Math.round(pct)}%`);
        }, state.orientation, state.lineSpacing, {
            ...buildOptions,
        });
    } catch (e) {
        throw new Error('HWPX 생성 실패: ' + e.message);
    }
    setStepState('generate', 'done');

    // ═══ 4단계: Validate (4영역 구조 검증) ═══
    setStepState('validate', 'active');
    setProgress(72);
    st('HWPX 구조를 검증하는 중...');

    let validation;
    try {
        const validationMargins = buildOptions.preserveSourcePageSetup && ir.pageSetup?.marginsHwp
            ? Object.fromEntries(Object.entries(ir.pageSetup.marginsHwp).map(([key, value]) => [key, Number(value) / 283.465]))
            : state.pageMargins;
        validation = await window.validateHwpx(hwpxBlob, validationMargins);
    } catch (e) {
        validation = { pass: false, issues: ['검증 실행 오류: ' + e.message] };
    }
    validation.assetWarnings = Array.isArray(ir.assetWarnings) ? ir.assetWarnings : [];
    validation.advice = checkDocument(ir);
    validation.notices = [...(ir.notices || []), ...docxStructureNotices(ir.audit, validation.metrics)];
    setStepState('validate', validation.pass ? 'done' : 'error');
    setProgress(82);

    // ═══ 5단계: Preview (미리보기 준비) ═══
    setStepState('preview', 'active');
    setProgress(88);
    await tick();
    setStepState('preview', 'done');

    // ═══ 6단계: Repair (자동 수정) ═══
    setStepState('repair', 'active');
    setProgress(93);
    const finalBlob = ensureHwpxBlob(hwpxBlob);  // 모바일 브라우저가 ZIP로 추론하지 않도록 MIME 고정
    state.hwpxBlob = finalBlob;  // 미리보기 버튼에서 참조
    setStepState('repair', 'done');

    // ═══ 7단계: Ship (다운로드 준비) ═══
    setStepState('ship', 'active');
    setProgress(98);
    st('다운로드를 준비하는 중...');
    await tick();
    // 직접 입력은 가상 파일명(문서.md 등) 대신 문서 제목 옵션이 반영된 ir.title로 파일명을 만든다.
    // 파일 업로드는 기존대로 입력 파일명을 유지한다.
    const pasteTitleBase = state.inputMode === 'paste' ? sanitizeBaseName(ir.title) : '';
    const fileName = `${pasteTitleBase || file.name.replace(/\.[^.]+$/, '')}.hwpx`;
    setStepState('ship', 'done');
    setProgress(100);

    return { blob: finalBlob, fileName, validation };
}


function renderWorkspaceRunSummary(summary) {
    const host = document.getElementById('workspace-run-summary');
    if (!host) return;
    const seconds = Math.max(0.1, Number(summary.durationMs || 0) / 1000).toFixed(1);
    // eslint-disable-next-line no-unsanitized/property -- summary values are finite counters formatted here
    host.innerHTML = `
        <div><span>전체</span><b>${Number(summary.total || 0).toLocaleString()}개</b></div>
        <div><span>성공</span><b>${Number(summary.ok || 0).toLocaleString()}개</b></div>
        <div><span>경고</span><b>${Number(summary.warn || 0).toLocaleString()}개</b></div>
        <div><span>실패</span><b>${Number(summary.error || 0).toLocaleString()}개</b></div>
        <div><span>처리 시간</span><b>${seconds}초</b></div>
        <div><span>출력 용량</span><b>${formatBytes(Number(summary.outputBytes || 0))}</b></div>
    `;
    host.hidden = false;
}

// ─────────────────────────────────────────────────────────────────────────
// [IR 미리보기]
//   변환된 IR JSON을 코드 블록에 표시
//   [보안] 반드시 textContent 사용 (innerHTML 절대 금지)
// ─────────────────────────────────────────────────────────────────────────
function updateIrPreview(ir, message = '') {
    const el = document.getElementById('ir-content');
    if (!el) return;
    // textContent는 HTML 파싱 없이 텍스트로만 처리 → XSS 불가
    el.textContent = ir ? JSON.stringify(ir, null, 2) : (message || '파일을 업로드하면 중간 표현(IR)이 여기에 표시됩니다.');
}


// ─────────────────────────────────────────────────────────────────────────
// [결과 표시 + 다운로드]
// ─────────────────────────────────────────────────────────────────────────

/** 변환에서 빠지거나 바뀐 내용 한 건을 문장으로 만든다. */
function noticeText(notice) {
    const count = Number(notice.count) || 1;
    return count > 1 ? `${notice.message} (${count.toLocaleString()}건)` : notice.message;
}

/** 변환 결과 카드 표시 */
function showResult({ url, fileName, size, validation }) {
    const area = document.getElementById('result-area');
    if (!area) return;
    const ext = state.file ? getFileExtension(state.file.name) : '';
    const inputLabel = getInputFormatLabel(ext);
    const summary = getConversionSummary();
    const issues = Array.isArray(validation.issues) ? validation.issues : [];
    const assetWarnings = Array.isArray(validation.assetWarnings) ? validation.assetWarnings : [];
    const notices = Array.isArray(validation.notices) ? validation.notices : [];
    const advice = Array.isArray(validation.advice) ? validation.advice : [];
    const issuePreview = issues.slice(0, 3);
    const sourceAudit = state.ir?.audit?.sourceFormat === 'docx' ? state.ir.audit : null;
    // PDF는 구조를 추론하므로, 추론에 쓴 근거를 사용자에게 그대로 보여준다.
    // 고정 백분율로 품질을 주장하지 않는다(AGENTS.md).
    const pdfAudit = state.ir?.audit?.sourceFormat === 'pdf' ? state.ir.audit : null;
    const govReport = state.govDocReport || null;
    const auditRepairCount = sourceAudit
        ? (sourceAudit.repairs || []).reduce((sum, item) => sum + (Number(item.count) || 0), 0)
        : 0;
    const auditIssueCount = sourceAudit
        ? (sourceAudit.issues || []).reduce((sum, item) => sum + (Number(item.count) || 0), 0)
        : 0;
    const auditMetrics = sourceAudit?.metrics || {};
    const outputMetrics = validation.metrics || {};
    const auditStatusLabel = sourceAudit?.status === 'repaired' ? '입력 결함 자동 복구'
        : sourceAudit?.status === 'valid' ? '입력 구조 정상'
            : sourceAudit?.status === 'recoverable-with-loss' ? '일부 손실 가능' : '입력 확인 필요';
    const officeCheckTitle = validation.pass ? '한컴오피스 최종 확인 권장' : '한컴오피스 확인 필수';
    const officeCheckDetail = validation.pass
        ? '글꼴·여백·표 너비는 미리보기와 다를 수 있습니다.'
        : '구조 검증 경고가 있어 한컴오피스에서 반드시 열어 확인하세요.';

    // 검증 결과에 따른 표시 텍스트
    const validText = validation.pass
        ? (notices.length
            ? `파일 구조는 정상입니다 — 다만 원본에서 빠지거나 바뀐 내용이 ${notices.length}가지 있습니다`
            : '주요 구조 검증 PASS — 한글 호환 패키지 조건 충족')
        : `구조 검증 경고 ${issues.length || 1}건 — 다운로드 전 미리보기를 확인하세요`;
    const validClass = validation.pass && !notices.length ? 'result-valid' : 'result-warn';
    const cardClass = validation.pass ? '' : ' result-card--warn';
    const autoText = state.autoDownload && validation.pass
        ? '자동 다운로드가 시작되었습니다. 필요하면 다시 다운로드하거나 미리보기를 여세요.'
        : !validation.pass
            ? '구조 검증 경고로 자동 다운로드를 중지했습니다. 경고를 확인한 뒤 필요할 때만 수동으로 내려받으세요.'
        : '자동 다운로드가 꺼져 있습니다. 아래 버튼으로 내려받으세요.';

    // [보안] URL은 blob: 스킴만 가능 (직접 생성했으므로 안전)
    //         escHtml()로 fileName을 이스케이프하여 XSS 방지
    // eslint-disable-next-line no-unsanitized/property -- cardClass is a static string; all user strings (fileName, inputLabel, etc.) wrapped in escHtml()
    area.innerHTML = `
        <div class="result-card${cardClass}">
            <div class="result-topline">
                <div class="result-file-row">
                    <span class="result-file-icon">📄</span>
                    <div class="result-file-info">
                        <strong>${escHtml(fileName)}</strong>
                        <span class="result-file-size">${formatBytes(size)} · 입력 ${escHtml(inputLabel)}</span>
                        <span class="result-download-location">
                            저장 위치: 브라우저 기본 다운로드 폴더
                            <small>설정에 따라 달라질 수 있습니다</small>
                        </span>
                    </div>
                </div>
                <div class="result-actions">
                    <a id="download-link"
                       href="${url}"
                       download="${escHtml(fileName)}"
                       type="application/hwp+zip"
                       class="btn-download btn-download-primary">
                        ⬇ HWPX 다운로드
                    </a>
                    <button class="btn-preview" id="preview-result-btn">
                        👁 미리보기
                    </button>
                    ${state.inputMode === 'paste' ? `
                    <button type="button" class="btn-preview" id="edit-paste-btn">
                        ✏ 내용 수정
                    </button>` : ''}
                    <button class="btn-secondary-export" id="export-hwp-btn"
                            title="구버전 한/글에서도 열리는 HWP 파일로 변환합니다">
                        ⬇ HWP로도 받기
                    </button>
                    <button class="btn-secondary-export" id="export-pdf-btn"
                            title="인쇄 대화상자에서 'PDF로 저장'을 선택하세요">
                        🖨 PDF로 저장
                    </button>
                </div>
            </div>
            <div class="result-hwp-export" id="hwp-export-slot" hidden></div>
            <div class="result-validation ${validClass}">
                <span class="result-validation-mark">${validation.pass && !notices.length ? '✓' : '!'}</span>
                <span>${escHtml(validText)}</span>
            </div>
            ${notices.length ? `
            <div class="result-notices">
                <strong>이 파일에서 빠지거나 바뀐 내용</strong>
                <ul>
                    ${notices.map(item => `<li>${escHtml(noticeText(item))}</li>`).join('')}
                </ul>
            </div>
            ` : ''}
            ${advice.length ? `
            <details class="result-advice">
                <summary>읽기 쉬운 문서 점검 — 고치면 좋은 점 ${advice.length}가지</summary>
                <p>사람과 AI가 표와 그림을 잘못 읽지 않게 돕는 안내입니다. 파일은 그대로 써도 됩니다.</p>
                <ul>
                    ${advice.map(item => `<li>${escHtml(item.message)}</li>`).join('')}
                </ul>
            </details>
            ` : ''}
            ${govReport && govReport.applied > 0 ? `
            <div class="result-gov-note">
                <strong>📑 공문서 항목 들여쓰기를 적용했습니다</strong>
                <span>「행정업무의 운영 및 혁신에 관한 규정」의 항목 기호 순서와 2타 들여쓰기를 따랐습니다.</span>
                <span class="gov-note-detail">
                    항목 ${escHtml(String(govReport.applied))}개 · 최대 ${escHtml(String(govReport.maxDepth + 1))}단계
                    · 사용된 기호 ${escHtml(Object.keys(govReport.byMarker).join(' '))}
                    ${govReport.attachments ? ` · 붙임 ${escHtml(String(govReport.attachments))}건` : ''}
                    ${govReport.hasEndMark ? ' · 끝. 표시 확인' : ''}
                </span>
                ${Object.keys(govReport.elements || {}).length ? `
                <span class="gov-note-detail">
                    인식한 구성요소: ${escHtml(Object.keys(govReport.elements).map(k => GOV_ELEMENT_LABELS[k] || k).join(' · '))}
                </span>` : ''}
                ${govReport.subject ? `
                <span>제목을 문서 제목으로 반영했습니다 — ${escHtml(govReport.subject)}</span>` : ''}
            </div>
            ` : ''}
            ${pdfAudit ? `
            <div class="result-inference-note">
                <strong>📕 PDF 구조는 추론한 결과입니다</strong>
                <span>PDF는 글자 좌표만 담는 형식이라 문단·제목·표를 아래 근거로 추론했습니다.</span>
                <dl class="inference-grid">
                    <div><dt>본문 글자 크기</dt><dd>${escHtml(String(pdfAudit.bodyFontSizePt))}pt</dd></div>
                    <div><dt>제목으로 본 크기</dt><dd>${escHtml(pdfAudit.headingSizesPt.length ? pdfAudit.headingSizesPt.join(', ') + 'pt' : '없음')}</dd></div>
                    <div><dt>쪽수</dt><dd>${escHtml(String(pdfAudit.pages))}쪽</dd></div>
                    <div><dt>추론 결과</dt><dd>제목 ${escHtml(String(pdfAudit.counts.headings))} · 문단 ${escHtml(String(pdfAudit.counts.paragraphs))} · 표 ${escHtml(String(pdfAudit.counts.tables))} · 목록 ${escHtml(String(pdfAudit.counts.listItems))}</dd></div>
                </dl>
                <span class="inference-warn">중첩 표·글꼴 이름·표 밖 도형과 페이지 배치는 가져오지 않습니다. 원본 문서 파일이 있다면 그쪽이 항상 더 정확합니다.</span>
            </div>
            ` : ''}
            ${sourceAudit ? `
            <div class="result-source-audit result-source-audit--${escHtml(sourceAudit.status || 'unknown')}">
                <div>
                    <strong>DOCX 사전 감사 · ${escHtml(auditStatusLabel)}</strong>
                    <span>발견 ${auditIssueCount.toLocaleString()}건 · 자동 정규화 ${auditRepairCount.toLocaleString()}건</span>
                </div>
                <dl>
                    <div><dt>문단 입력→출력</dt><dd>${Number(auditMetrics.paragraphs || 0).toLocaleString()}→${Number(outputMetrics.paragraphs || 0).toLocaleString()}</dd></div>
                    <div><dt>표 입력→출력</dt><dd>${Number(auditMetrics.tables || 0).toLocaleString()}→${Number(outputMetrics.tables || 0).toLocaleString()}</dd></div>
                    <div><dt>행 입력→출력</dt><dd>${Number(auditMetrics.rows || 0).toLocaleString()}→${Number(outputMetrics.rows || 0).toLocaleString()}</dd></div>
                    <div><dt>셀 입력→출력</dt><dd>${Number(auditMetrics.cells || 0).toLocaleString()}→${Number(outputMetrics.cells || 0).toLocaleString()}</dd></div>
                    <div><dt>줄바꿈 입력→출력</dt><dd>${Number(auditMetrics.lineBreaks || 0).toLocaleString()}→${Number(outputMetrics.lineBreaks || 0).toLocaleString()}</dd></div>
                </dl>
                <small>구조 개수 보존과 패키지 검증을 통과해도 Word·한컴의 페이지 나눔 차이는 한컴오피스에서 최종 확인해야 합니다.</small>
            </div>
            ` : ''}
            <div class="result-trust-list" aria-label="산출물 신뢰도 요약">
                <span class="${validation.pass ? 'trust-ok' : 'trust-warn'}"><b>검증</b>${validation.pass ? '패키지 구조 통과' : '구조 확인 필요'}</span>
                <span class="trust-info"><b>처리</b>브라우저 내부</span>
                <span class="trust-info"><b>결과 보관</b>이 화면을 닫거나 초기화할 때까지</span>
            </div>
            ${issuePreview.length ? `
                <ul class="result-issues">
                    ${issuePreview.map(issue => `<li>${escHtml(issue)}</li>`).join('')}
                    ${issues.length > issuePreview.length ? `<li>외 ${issues.length - issuePreview.length}건</li>` : ''}
                </ul>
            ` : ''}
            ${assetWarnings.length ? `
                <ul class="result-issues">
                    ${assetWarnings.slice(0, 3).map(item => `<li>이미지 제외: ${escHtml(item.reason || '불러오기 실패')}</li>`).join('')}
                    ${assetWarnings.length > 3 ? `<li>외 ${assetWarnings.length - 3}건</li>` : ''}
                </ul>
            ` : ''}
            <dl class="result-summary">
                <div><dt>변환된 파일명</dt><dd>${escHtml(fileName)}</dd></div>
                <div><dt>입력 포맷</dt><dd>${escHtml(inputLabel)}</dd></div>
                <div><dt>보존된 요소</dt><dd>${escHtml(summary.preserved)}</dd></div>
                <div><dt>제외/손실된 요소</dt><dd>${escHtml(summary.lossy)}</dd></div>
            </dl>
            <div class="result-office-note">
                <strong>${escHtml(officeCheckTitle)}</strong>
                <span>${escHtml(officeCheckDetail)}</span>
            </div>
            ${ext === 'hwp' ? `
            <div class="result-hwpx-converter-tip">
                <strong>📦 서식을 더 정확히 보존하려면</strong>
                <span>한컴 공식 <b>HWPX 변환기(Add-in)</b>를 사용하면 HWP 파일을 한컴오피스 엔진으로 HWPX로 변환해 서식 보존도가 가장 높습니다.<br>다운로드 센터에서 왼쪽 메뉴 [추가 기능(Add-in)] → "HWPX 변환기"를 선택하세요.</span>
                <a href="${HWPX_CONVERTER_DOWNLOAD_URL}" target="_blank" rel="noopener noreferrer" class="btn-hwpx-converter">한컴 다운로드 센터 →</a>
            </div>
            ` : ''}
            <p class="result-note">${escHtml(autoText)}</p>
        </div>
    `;
    area.style.display = 'block';
    area.querySelector('#download-link')?.addEventListener('click', () => {
        markDownloaded();
        const validationEl = area.querySelector('.result-validation');
        if (validationEl && !validationEl.textContent.includes('다운로드됨')) {
            validationEl.textContent += ' (다운로드됨)';
        }
        // 수동 다운로드 클릭 시에도 인디케이터 표시
        const ind = document.getElementById('dl-indicator');
        if (ind) {
            ind.hidden = false;
            setTimeout(() => { ind.hidden = true; }, 2800);
        }
    });
    area.querySelector('#preview-result-btn')?.addEventListener('click', () => openPreview(state.hwpxBlob));
    area.querySelector('#edit-paste-btn')?.addEventListener('click', () => {
        goWorkspace('settings');
        document.getElementById('paste-input')?.focus();
    });
    area.querySelector('#export-hwp-btn')?.addEventListener('click', ev => {
        runHwpExport(ev.currentTarget, fileName);
    });
    area.querySelector('#export-pdf-btn')?.addEventListener('click', ev => {
        runPdfPrint(ev.currentTarget, fileName);
    });
    area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * HWPX 결과를 HWP 5.0 바이너리로도 내보낸다.
 *
 * 2026년 10월부터 공공 문서 시스템이 hwp 첨부를 제한하는 방향이지만, 현장에는
 * 아직 HWPX를 열지 못하는 구버전 한/글이 남아 있다. 그 수신자에게 보낼 때 쓰는
 * 보조 산출물이며, 주 산출물은 계속 HWPX다.
 *
 * 엔진(@rhwp/core)은 선택 기능이라 여기서만 동적 import한다. 실패해도
 * 이미 만들어진 HWPX 다운로드에는 아무 영향이 없어야 한다.
 */
async function runHwpExport(btn, hwpxFileName) {
    const slot = document.getElementById('hwp-export-slot');
    if (!slot || !state.hwpxBlob) return;

    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ HWP 변환 중…';
    slot.hidden = false;
    slot.textContent = 'HWP 변환 엔진을 불러오는 중입니다… (최초 1회 약 8MB)';

    try {
        const { exportHwpxToHwp, swapExtension, REVERSE_FORMATS } =
            await import('./reverse-export.js');
        const buffer = await state.hwpxBlob.arrayBuffer();
        const { blob, report, verify } = await exportHwpxToHwp(buffer);
        const hwpName = swapExtension(hwpxFileName, REVERSE_FORMATS.hwp.ext);
        const url = URL.createObjectURL(blob);

        // 결과 URL도 기존 정리 타이머 대상에 포함되도록 큐에 부속시킨다
        state.hwpExportUrls = state.hwpExportUrls || [];
        state.hwpExportUrls.push(url);

        // 사실만 적는다 — 손실이 있으면 있다고 쓴다(보존도 과장 금지).
        const lossNote = !report.known
            ? '변환 엔진이 손실 보고서를 주지 않았습니다. 한/글에서 직접 확인하세요.'
            : report.count === 0
                ? '변환 엔진이 보고한 손실 항목은 없습니다.'
                : `변환 엔진이 손실 ${report.count}건을 보고했습니다.`;
        const pageNote = verify.known && verify.pageCountStable
            ? `쪽수 ${verify.pageCountAfter}쪽 유지`
            : verify.known
                ? `쪽수 ${verify.pageCountBefore} → ${verify.pageCountAfter}`
                : '쪽수 확인 불가';

        // eslint-disable-next-line no-unsanitized/property -- url is a blob: URL we created; all text wrapped in escHtml()
        slot.innerHTML = `
            <div class="hwp-export-done">
                <a class="btn-download btn-download--secondary" href="${url}" download="${escHtml(hwpName)}"
                   type="${escHtml(REVERSE_FORMATS.hwp.mimeType)}">⬇ ${escHtml(hwpName)}</a>
                <span class="hwp-export-meta">${escHtml(pageNote)} · ${escHtml(lossNote)}</span>
                <span class="hwp-export-hint">
                    HWP는 구버전 한/글 수신자를 위한 보조 파일입니다.
                    공공 문서 제출에는 HWPX를 쓰세요.
                </span>
            </div>
        `;
        btn.textContent = '✓ HWP 준비됨';
        track('hwp_export_success', { loss: String(report.count ?? -1) });
    } catch (err) {
        console.error('[HWP 내보내기]', err);
        slot.textContent = '';
        const p = document.createElement('p');
        p.className = 'hwp-export-error';
        p.textContent = `HWP로 변환하지 못했습니다: ${err.message || err}`;
        slot.appendChild(p);
        btn.disabled = false;
        btn.textContent = originalLabel;
        track('hwp_export_fail', {});
    }
}

/**
 * HWPX를 인쇄 대화상자로 넘겨 사용자가 PDF로 저장하게 한다.
 *
 * PDF 라이브러리를 vendor에 추가하지 않는다. 브라우저 인쇄의 "PDF로 저장"이
 * 이미 모든 대상 브라우저에 있고, 공급망을 늘리지 않는 편이 이 저장소의
 * 기존 결정(vendor 최소화·SRI 고정)과 맞다.
 *
 * ⚠ print()는 사용자 제스처 안에서 호출돼야 하므로 클릭 핸들러에서 직접 부른다.
 */
async function runPdfPrint(btn, hwpxFileName) {
    const slot = document.getElementById('hwp-export-slot');
    if (!state.hwpxBlob) return;

    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ 페이지 준비 중…';
    if (slot) {
        slot.hidden = false;
        slot.textContent = '문서를 페이지로 렌더링하는 중입니다… (최초 1회 엔진 약 8MB)';
    }

    try {
        const { printHwpxAsPdf } = await import('./reverse-export.js');
        const buffer = await state.hwpxBlob.arrayBuffer();
        const docTitle = String(hwpxFileName || '문서').replace(/\.hwpx?$/i, '');
        const { pageCount, truncated } = await printHwpxAsPdf(buffer, docTitle);

        if (slot) {
            slot.textContent = truncated
                ? `${pageCount}쪽 중 앞부분만 인쇄 문서로 만들었습니다. 인쇄 대화상자에서 "PDF로 저장"을 선택하세요.`
                : `${pageCount}쪽을 인쇄 문서로 만들었습니다. 인쇄 대화상자에서 "PDF로 저장"을 선택하세요.`;
        }
        btn.textContent = '🖨 다시 인쇄';
        btn.disabled = false;
        track('pdf_print_success', { pages: String(pageCount) });
    } catch (err) {
        console.error('[PDF 인쇄]', err);
        if (slot) {
            slot.textContent = '';
            const p = document.createElement('p');
            p.className = 'hwp-export-error';
            p.textContent = `인쇄 문서를 만들지 못했습니다: ${err.message || err}`;
            slot.appendChild(p);
        }
        btn.disabled = false;
        btn.textContent = originalLabel;
        track('pdf_print_fail', {});
    }
}

/** 배치 변환 결과 — 파일별 행 목록 + 전체 ZIP 다운로드 버튼 */
function showBatchResults({ okCount, warnCount, errCount, total }) {
    const area = document.getElementById('result-area');
    if (!area) return;

    const successCount = okCount + warnCount;
    const cardClass = (errCount && !successCount) ? ' result-card--error'
        : ((warnCount || errCount) ? ' result-card--warn' : '');

    const rows = state.queue.map(item => {
        if (item.status === 'error') {
            const failure = classifyConversionError(item.error, item.ext);
            return `
                <li class="batch-row batch-row--error" data-id="${item.id}">
                    <span class="batch-row-icon">⚠️</span>
                    <div class="batch-row-main">
                        <strong class="batch-row-name">${escHtml(item.file.name)}</strong>
                        <span class="batch-row-meta">실패 · ${escHtml(failure.category)} — ${escHtml(failure.action)}</span>
                    </div>
                    <span class="batch-row-status batch-status--err">실패</span>
                </li>
            `;
        }
        const warn = item.status === 'warn';
        const inputLabel = getInputFormatLabel(item.ext);
        return `
            <li class="batch-row" data-id="${item.id}">
                <span class="batch-row-icon">${warn ? '⚠️' : '✅'}</span>
                <div class="batch-row-main">
                    <strong class="batch-row-name">${escHtml(item.fileName)}</strong>
                    <span class="batch-row-meta">${formatBytes(item.blob.size)} · 입력 ${escHtml(inputLabel)}${warn ? ' · 구조 확인 필요' : ''}</span>
                    ${(item.validation?.notices || []).map(n => `<span class="batch-row-notice">${escHtml(noticeText(n))}</span>`).join('')}
                </div>
                <div class="batch-row-actions">
                    <button type="button" class="batch-preview" data-id="${item.id}">👁 미리보기</button>
                    <a class="batch-download" href="${item.url}" download="${escHtml(item.fileName)}" type="application/hwp+zip">⬇ 받기</a>
                </div>
                <span class="batch-row-status ${warn ? 'batch-status--warn' : 'batch-status--ok'}">${warn ? '경고' : '완료'}</span>
            </li>
        `;
    }).join('');

    // eslint-disable-next-line no-unsanitized/property -- cardClass is a static string; all user strings in rows built with escHtml()
    area.innerHTML = `
        <div class="result-card${cardClass}">
            <div class="batch-result-head">
                <div class="batch-result-title">
                    <strong>배치 변환 완료 — ${total}개 중 성공 ${okCount} · 경고 ${warnCount} · 실패 ${errCount}</strong>
                    <span>각 파일은 개별 HWPX로 변환되었습니다. 한컴오피스에서 최종 확인을 권장합니다.</span>
                </div>
                ${successCount ? `<button type="button" id="batch-zip-btn" class="btn-download btn-download-primary">⬇ 전체 ZIP 다운로드 (${successCount})</button>` : ''}
                <button type="button" id="batch-report-btn" class="btn-secondary-export" title="변환 결과를 CSV 파일로 저장합니다">📋 변환 리포트</button>
            </div>
            <ul class="batch-result-list">${rows}</ul>
            <div class="result-download-location">
                저장 위치: 브라우저 기본 다운로드 폴더
                <small>설정에 따라 달라질 수 있습니다 · 결과는 이 화면을 닫거나 초기화할 때까지 받을 수 있습니다</small>
            </div>
        </div>
    `;
    area.style.display = 'block';

    area.querySelector('#batch-zip-btn')?.addEventListener('click', downloadAllAsZip);
    area.querySelector('#batch-report-btn')?.addEventListener('click', downloadBatchReport);
    area.querySelectorAll('.batch-preview').forEach(btn => {
        btn.addEventListener('click', () => {
            const item = state.queue.find(q => q.id === btn.dataset.id);
            if (!item || !item.blob) return;
            // 미리보기는 단일 참조를 사용하므로 선택 항목으로 맞춘다
            state.file = item.file;
            state.hwpxBlob = item.blob;
            state.downloadUrl = item.url;
            openPreview(item.blob);
        });
    });
    area.querySelectorAll('.batch-download').forEach(a => {
        a.addEventListener('click', () => {
            const ind = document.getElementById('dl-indicator');
            if (ind) { ind.hidden = false; setTimeout(() => { ind.hidden = true; }, 2800); }
        });
    });
    area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** 성공/경고 결과 blob들을 JSZip으로 묶어 한 번에 다운로드 */
/**
 * 변환 결과를 CSV 리포트로 저장한다.
 *
 * 기관에서 문서를 일괄 전환할 때 필요한 것은 파일만이 아니라 **무엇이
 * 어떻게 처리됐는지의 기록**이다. 실패한 파일, 구조 경고가 난 파일,
 * 제외된 항목을 남겨야 다음 사람이 이어받을 수 있다.
 *
 * 실패를 감추지 않는다 — 성공 행만 담으면 리포트가 거짓말이 된다.
 */
function downloadBatchReport() {
    const esc = (v) => {
        const t = String(v ?? '');
        return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };

    const rows = [[
        '원본 파일', '입력 형식', '결과', '출력 파일', '출력 크기(B)',
        '문단', '표', '행', '셀', '경고/오류', '빠지거나 바뀐 내용',
    ]];

    // ZIP 안에서 실제로 쓰이는 이름을 그대로 적는다. 확장자만 다른 동명 파일이
    // 섞이면(sample.csv·sample.json → 둘 다 sample.hwpx) ZIP은 이름을 바꿔 담는데,
    // 리포트가 바뀌기 전 이름을 적으면 둘이 어긋나 대조가 안 된다.
    const usedNames = new Set();

    for (const item of state.queue) {
        const m = item.validation?.metrics || {};
        let status, note = '';
        if (item.status === 'error') {
            status = '실패';
            note = classifyConversionError(item.error, item.ext).action;
        } else if (item.status === 'warn' || (item.validation && !item.validation.pass)) {
            status = '구조 경고';
            note = (item.validation?.issues || []).join(' / ');
        } else {
            status = '성공';
        }

        const outName = item.blob && item.fileName ? uniqueZipName(item.fileName, usedNames) : '';

        rows.push([
            item.file?.name || '',
            (item.ext || '').toUpperCase(),
            status,
            outName,
            item.blob ? item.blob.size : '',
            m.paragraphs ?? '', m.tables ?? '', m.rows ?? '', m.cells ?? '',
            note,
            (item.validation?.notices || []).map(noticeText).join(' / '),
        ]);
    }

    // Excel이 UTF-8 CSV를 한글 깨짐 없이 열려면 BOM이 필요하다.
    const csv = '﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n') + '\r\n';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `변환리포트_${ymdStamp()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function downloadAllAsZip() {
    if (typeof JSZip === 'undefined') {
        showToast('<strong>ZIP 라이브러리를 불러오지 못했습니다</strong> <span>파일별 받기 버튼을 이용해 주세요.</span>', { timeout: 6000 });
        return;
    }
    const ready = state.queue.filter(q => q.blob && (q.status === 'done' || q.status === 'warn'));
    if (!ready.length) return;

    const ind = document.getElementById('dl-indicator');
    if (ind) ind.hidden = false;
    try {
        const zip = new JSZip();
        const used = new Set();
        for (const item of ready) {
            zip.file(uniqueZipName(item.fileName, used), item.blob);
        }
        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `변환결과_${ymdStamp()}.zip`;
        markDownloaded(ready);
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
        console.error('[To HWPX] ZIP 생성 오류:', e);
        showToast('<strong>ZIP 생성 중 오류가 발생했습니다</strong> <span>파일별 받기 버튼을 이용해 주세요.</span>', { timeout: 6000 });
    } finally {
        if (ind) setTimeout(() => { ind.hidden = true; }, 1200);
    }
}

/** ZIP 내 중복 파일명을 'name (2).hwpx'로 유일화 */
function uniqueZipName(fileName, used) {
    const name = normalizeHwpxFileName(fileName);
    if (!used.has(name)) { used.add(name); return name; }
    const base = name.replace(/\.hwpx$/i, '');
    let i = 2;
    while (used.has(`${base} (${i}).hwpx`)) i++;
    const unique = `${base} (${i}).hwpx`;
    used.add(unique);
    return unique;
}

/** YYYYMMDD 날짜 스탬프 (ZIP 파일명용) */
function ymdStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function showFailureResult(err) {
    const area = document.getElementById('result-area');
    if (!area) return;
    const ext = state.file ? getFileExtension(state.file.name) : '';
    const failure = classifyConversionError(err, ext);
    const inputLabel = ext ? getInputFormatLabel(ext) : '선택한 파일';
    area.innerHTML = `
        <div class="result-card result-card--error">
            <div class="failure-head">
                <strong>${escHtml(failure.title)}</strong>
                <span>${escHtml(failure.category)}</span>
            </div>
            <div class="result-summary">
                <p><strong>입력 포맷</strong> ${escHtml(inputLabel)}</p>
                <p><strong>원인</strong> ${escHtml(failure.reason)}</p>
                <p><strong>다음 행동</strong> ${escHtml(failure.action)}</p>
            </div>
        </div>
    `;
    if (err?.code === 'PDF_NO_TEXT') {
        area.querySelector('.result-card').insertAdjacentHTML('beforeend', `
            <div class="ocr-offer">
                <button type="button" class="btn-secondary" id="ocr-run">글자 인식으로 변환</button>
                <p>글자를 잘못 읽을 수 있어 원본과 대조해야 합니다. 쪽마다 몇 초씩 걸리고, 처음 한 번 약 9MB를 받습니다. 파일은 이 브라우저 밖으로 나가지 않습니다.</p>
            </div>`);
    }
    document.getElementById('ocr-run')?.addEventListener('click', () => {
        const item = state.queue[0];
        if (!item || state.queue.length !== 1 || state.isConverting) return;
        ocrFiles.add(item.file);
        runConversionPipeline();
    });
    area.style.display = 'block';
    area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function formatSpecificRecovery(ext) {
    const map = {
        docx: 'Word에서 파일을 다시 저장한 뒤 시도하세요. 표·이미지가 복잡하면 DOCX를 단순화하거나 한컴에서 직접 HWPX로 저장해 보세요.',
        odt: 'LibreOffice나 Word에서 암호를 풀고 ODT로 다시 저장한 뒤 시도하세요. 계속 실패하면 DOCX로 저장해 변환해 보세요.',
        rtf: 'Word나 워드패드에서 열어 RTF 또는 DOCX로 다시 저장한 뒤 시도하세요. 확장자만 바꾼 파일이면 원래 확장자로 올려 주세요.',
        hwp: 'HWP는 베타 입력입니다. 한컴 공식 HwpxConverter로 HWPX로 먼저 변환하거나, 한컴오피스에서 HWPX/DOCX로 다시 저장한 파일을 사용하면 성공 가능성이 높습니다.',
        hwpx: '이미 HWPX인 파일은 변환보다 원본 사용을 권장합니다. 복구가 목적이면 한컴에서 열리는지 먼저 확인하세요.',
        json: 'JSON 문법 오류가 없는지 확인하고, 너무 깊은 중첩이나 큰 배열은 나누어 변환해 보세요.',
        ipynb: '노트북 JSON 구조가 깨지지 않았는지 확인하고, 이미지·차트 출력이 많다면 Markdown 또는 DOCX로 내보낸 뒤 변환해 보세요.',
        epub: '잠긴 책(DRM)은 변환할 수 없습니다. 잠금이 없는 책이라면 전자책 관리 프로그램에서 EPUB으로 다시 저장한 뒤 시도하세요.',
        xlsx: '보이는 시트를 모두 변환합니다. 필요 없는 시트를 숨기고, 차트·그림을 줄인 뒤 다시 시도하세요.',
        xls: '가능하면 XLSX로 다시 저장하고, 필요한 시트를 맨 앞으로 옮긴 뒤 다시 시도하세요.',
        csv: '구분자와 따옴표가 깨지지 않았는지 확인하고, Excel에서 CSV UTF-8로 다시 저장해 보세요.',
        md: 'Markdown 문법을 단순화하고, 복잡한 인라인 HTML이나 이미지가 많으면 제거한 뒤 다시 시도하세요.',
        markdown: 'Markdown 문법을 단순화하고, 복잡한 인라인 HTML이나 이미지가 많으면 제거한 뒤 다시 시도하세요.',
        html: '본문만 남긴 HTML로 다시 저장해 보세요. script, style, 외부 리소스, 복잡한 CSS 레이아웃은 변환 대상이 아닙니다.',
        htm: '본문만 남긴 HTML로 다시 저장해 보세요. script, style, 외부 리소스, 복잡한 CSS 레이아웃은 변환 대상이 아닙니다.',
        txt: '파일 인코딩을 UTF-8 또는 EUC-KR로 다시 저장한 뒤 시도하세요.',
        text: '파일 인코딩을 UTF-8 또는 EUC-KR로 다시 저장한 뒤 시도하세요.',
    };
    return map[ext] || '파일을 다시 저장한 뒤 재시도하고, 계속 실패하면 더 단순한 입력 포맷(TXT, MD, DOCX)으로 변환해 보세요.';
}

function classifyConversionError(err, ext = '') {
    const msg = String(err?.message || err || '');
    const recovery = formatSpecificRecovery(ext);
    if (err?.code === 'PDF_NO_TEXT') {
        return {
            category: '스캔한 PDF',
            title: '글자 정보가 없는 PDF입니다.',
            reason: msg.replace(/^파일 파싱 실패: /, ''),
            action: state.queue.length > 1
                ? '원본 문서 파일로 변환하세요. 이 파일만 따로 올리면 글자 인식을 쓸 수 있습니다.'
                : '원본 문서 파일이 있으면 그 파일로 변환하세요. 없으면 글자 인식으로 변환할 수 있습니다.',
        };
    }
    if (/지원하지 않는|unsupported|확장자|format/i.test(msg)) {
        return {
            category: '지원하지 않는 포맷',
            title: '이 파일 형식은 바로 변환할 수 없습니다.',
            reason: msg,
            action: `입력 포맷(${SUPPORTED_FORMAT_LABEL})으로 저장한 뒤 다시 선택하세요.`,
        };
    }
    if (/크기 초과|처리 한도|too large|20MB|50MB|100MB|용량|size/i.test(msg)) {
        return {
            category: '파일 크기',
            title: '파일이 브라우저에서 처리하기에 너무 큽니다.',
            reason: msg,
            action: `${recovery} 문서가 크다면 나누거나 이미지·불필요한 시트를 줄여 주세요.`,
        };
    }
    if (/파싱|parse|JSON|ZIP|로드 실패|손상|압축/i.test(msg)) {
        return {
            category: '파싱 오류',
            title: '파일 내용을 읽는 중 문제가 생겼습니다.',
            reason: msg,
            action: recovery,
        };
    }
    if (/HWP5|바이너리|구조|검증|미지원|unsupported structure/i.test(msg)) {
        return {
            category: '지원하지 않는 구조',
            title: '파일 안의 일부 구조를 변환할 수 없습니다.',
            reason: msg,
            action: recovery,
        };
    }
    if (/download|다운로드|차단|blocked|not allowed/i.test(msg)) {
        return {
            category: '브라우저 다운로드 차단',
            title: '브라우저가 자동 다운로드를 막았습니다.',
            reason: msg,
            action: '완료 카드의 HWPX 다운로드 버튼을 직접 누르거나 브라우저 다운로드 허용 설정을 확인하세요.',
        };
    }
    return {
        category: '변환 처리',
        title: '변환을 완료하지 못했습니다.',
        reason: msg || '알 수 없는 오류가 발생했습니다.',
        action: recovery,
    };
}

function getInputFormatLabel(ext) {
    const info = getFormatInfoForExt(ext);
    return info ? `${info.name} (.${String(ext || '').toUpperCase()})` : `.${String(ext || '').toUpperCase()}`;
}

function getConversionSummaryForExt(ext) {
    const summaries = {
        pdf: {
            preserved: '본문 글자와 문단, 추론한 제목 단계, 괘선 표(가로·세로 병합·셀 음영·열 너비), 들여쓴 목록, 굵게·기울임·글자색, 본문 그림, 2단 읽기 순서',
            lossy: '중첩 표, 글꼴 이름, 페이지 배치, 표 밖의 도형·벡터 장식, 테두리 색·굵기. 스캔 이미지 PDF는 글자 인식을 고를 때만 변환하며 틀린 글자가 있을 수 있음',
        },
        md: {
            preserved: '제목, 문단, 목록, 표, 코드블록, 클릭 가능한 본문·표 안 링크, PNG/JPEG/GIF/BMP/WebP 이미지, GFM 각주, sup/sub 첨자, YAML frontmatter 제목',
            lossy: '상대경로·접근 차단 이미지의 실제 그림, Markdown 표 칸의 그림, 복잡한 HTML, 사용자 정의 스타일, 페이지 배치',
        },
        markdown: {
            preserved: '제목, 문단, 목록, 표, 코드블록, 클릭 가능한 본문·표 안 링크, PNG/JPEG/GIF/BMP/WebP 이미지, GFM 각주, sup/sub 첨자, YAML frontmatter 제목',
            lossy: '상대경로·접근 차단 이미지의 실제 그림, Markdown 표 칸의 그림, 복잡한 HTML, 사용자 정의 스타일, 페이지 배치',
        },
        html: {
            preserved: 'h1-h6, p, 줄바꿈, 중첩 ul/ol, 병합 표와 표 안 링크·서식, strong/em/u/s/sup/sub, 일부 글자색과 태그 없는 일반 텍스트, 본문·표 칸의 그림과 그림 설명, 수식(MathML), 원본 우선 서식 정책',
            lossy: '웹 화면 배치, CSS 레이아웃, 상대 경로·접근 차단 그림의 실제 그림, SVG·CSS 배경 그림, 그림에 걸린 링크, 스크립트',
        },
        htm: {
            preserved: 'h1-h6, p, ul/ol, table, strong/em/sup/sub 중심 구조, 본문·표 칸의 그림과 그림 설명',
            lossy: 'CSS 레이아웃, 상대 경로·접근 차단 그림의 실제 그림, SVG·CSS 배경 그림, 그림에 걸린 링크, 스크립트',
        },
        docx: {
            preserved: 'OOXML 결함 안전 복구, 원본 용지·여백·기본 글자 크기, 문단 들여쓰기·간격·줄 간격·탭, 본문·제목(크기·번호)·목록, 표 폭·열 비율·테두리·표 스타일 색·셀 다중 문단·병합, 수동 줄바꿈, 링크·인라인 서식(위아래 첨자 포함)·강조색·이미지, 각주·미주, 가나다·원문자·로마자 번호, 구역별 용지·다단·머리글·바닥글·쪽 번호(첫 쪽·짝수 쪽 전용 포함), 쪽 나눔, 워드 수식, 글상자의 글, 차트와 스마트아트의 글',
            lossy: '머리글·바닥글의 글자 서식과 표 테두리, Word 테마·정밀 페이지 배치, 변경 추적 표시, 숨긴 글, 글상자의 위치와 테두리, 스마트아트의 모양',
        },
        pptx: {
            preserved: '슬라이드 순서, 제목·본문 텍스트, 글머리 목록, 굵게·기울임·밑줄·취소선·위아래 첨자·글자색·링크, 슬라이드 안 표(병합·칸 바탕색·머리행 색 포함), 그림, 차트와 스마트아트의 글, 그룹 도형 내부 콘텐츠, 발표자 노트',
            lossy: '슬라이드 레이아웃·디자인·애니메이션, 도형 위치(텍스트 상자 외), 흰 종이에서 읽기 어려운 밝은 글자색, 제목의 글자색과 링크, 글꼴·글자 크기·본문 맞춤, 표 줄무늬 색과 테두리, 스마트아트의 모양, 끼워 넣은 엑셀·워드 개체의 편집(미리 보기 그림만)',
        },
        odt: {
            preserved: '제목과 개요 번호, 문단 맞춤·들여쓰기·간격·줄 간격, 굵게·기울임·밑줄·취소선·위아래 첨자·글자색·바탕색·글자 크기(부모 스타일 포함), 웹·메일 링크, 이어지는 번호와 중첩 목록, 표(병합·테두리·칸 바탕색·열 너비·머리행 반복), 그림과 설명, 각주·미주, 쪽 나눔, 용지·여백·다단·머리글·바닥글·쪽 번호, 수식(한글 수식으로), 글상자의 글',
            lossy: '글상자·도형의 위치와 모양, 주석, 숨긴 글, 글꼴, 제목의 링크, 머리글의 글자 서식. 바꾸지 못한 수식은 한 줄 글자로, 차트는 미리 보기 그림이 있을 때만 그림으로 남김',
        },
        rtf: {
            preserved: '제목, 문단 맞춤·들여쓰기·간격·줄 간격, 굵게·기울임·밑줄·취소선·위아래 첨자·글자색·바탕색·글자 크기, 웹·메일 링크, 번호와 중첩 목록, 표(병합·테두리·칸 바탕색·열 너비·표 속의 표·머리행 반복), 그림, 각주·미주·주석(각주로), 워드 수식, 쪽 나눔, 용지·여백·다단·머리글·바닥글·쪽 번호, 글상자의 글',
            lossy: '글상자의 위치와 모양, 도형, 숨긴 글, 글꼴, 제목의 링크, 머리글의 글자 서식',
        },
        txt: {
            preserved: '원문 텍스트, 원래 번호, 줄바꿈, 빈 줄 기준 문단',
            lossy: '제목 구조, 표 구조, 굵게/색상 같은 서식 정보',
        },
        text: {
            preserved: '원문 텍스트, 원래 번호, 줄바꿈, 빈 줄 기준 문단',
            lossy: '제목 구조, 표 구조, 굵게/색상 같은 서식 정보',
        },
        csv: {
            preserved: 'CSV·탭 구분 표의 행/열, 빈 셀, 첫 행 머리글, 긴 텍스트',
            lossy: '셀 병합, 수식 자체, 색상, 차트, 이미지, 여러 시트',
        },
        xlsx: {
            preserved: '보이는 모든 시트의 행/열, 칸 병합, 칸 바탕색, 글자 색·굵게·기울임·밑줄·취소선·위아래 첨자, 가로 맞춤, 웹·메일 링크, 열 너비 비율, 시트 이름, 날짜, 빈 셀, 첫 행 머리글, 차트(한글 차트로), 그림',
            lossy: '숨긴 시트, 수식 자체, 차트·그림의 놓인 자리(표 아래로 모음), 도형과 글상자, 글꼴·글자 크기·테두리·조건부 서식',
        },
        xls: {
            preserved: '보이는 모든 시트의 행/열, 칸 병합, 칸 바탕색, 열 너비 비율, 시트 이름, 날짜, 빈 셀, 첫 행 머리글',
            lossy: '숨긴 시트, 수식 자체, 차트, 이미지, 글자 색·굵게 같은 글자 서식, 맞춤, 링크, 테두리·조건부 서식',
        },
        json: {
            preserved: '객체/배열 값, 키-값 표, 객체 배열의 행형 표, 정규화된 IR',
            lossy: '보고서형 레이아웃, 데이터 타입 의미, 원본 들여쓰기',
        },
        ipynb: {
            preserved: '마크다운 셀, 코드 셀, 텍스트 출력과 오류 출력, 코드 셀 이미지 출력(PNG/JPEG)',
            lossy: '실행 상태, 차트 라이브러리 위젯 출력, 메타데이터, 일부 복잡한 LaTeX 수식(원문 글자로 남김)',
        },
        epub: {
            preserved: '책 제목, 장의 순서(장마다 새 쪽), 제목·문단·목록, 표와 병합, 굵게·기울임·밑줄, 웹·메일 링크, 책 안의 그림과 표지, 표시가 있는 각주·미주, 수식(한글 수식으로), 루비(글(읽기) 모양)',
            lossy: '글꼴·글자 크기·맞춤 같은 CSS 모양, 목차 쪽, 책 안에서 오가는 링크, SVG 그림, 소리·동영상. 바꾸지 못한 수식은 한 줄 글자로 남김',
        },
        hwp: {
            preserved: '본문 글, 표(병합·열 너비·테두리·바탕색·표 안의 표와 그림), 그림, 자동 번호·글머리표, 들여쓰기·정렬·줄 간격, 글꼴·장평·자간, 글자 크기·색, 위아래 첨자, 링크, 각주·미주, 용지·구역·다단, 머리말·꼬리말·쪽 번호',
            lossy: '글상자·글맵시의 위치와 모양, 차트·동영상, 그러데이션 바탕',
        },
        hwpx: {
            preserved: '이미 HWPX이므로 원본 사용 권장. 다시 변환하면 글·표·그림·차트·번호·글꼴·문단 모양을 옮김',
            lossy: '글상자·글맵시의 위치와 모양, 동영상, 그러데이션 바탕',
        },
    };
    return summaries[ext] || {
        preserved: '텍스트 중심 구조',
        lossy: '이미지, 복잡한 서식, 외부 리소스, 정교한 레이아웃',
    };
}

function getConversionSummary() {
    const ext = state.file ? getFileExtension(state.file.name) : '';
    return getConversionSummaryForExt(ext);
}

function hasSourceFormatting(ext) {
    return ['docx', 'odt', 'rtf', 'html', 'htm', 'xlsx', 'xls', 'hwp', 'hwpx'].includes(String(ext || '').toLowerCase());
}

function effectiveBuildOptionsForFile(file) {
    const ext = getFileExtension(file?.name || '');
    const policy = state.stylePolicy || 'balanced';
    // 한글 문서의 제목은 문서 정보에만 넣는다. 직접 적은 제목은 본문 위에 찍는다.
    const hwpTitle = HWP_EXTENSIONS.has(ext) && state.titleSource !== 'custom' ? 'metadata' : false;
    // 원본의 문단 간격은 사용자가 간격을 따로 고르지 않았을 때 쓴다.
    const sourceSpacing = policy === 'source' || (policy === 'balanced' && state.paragraphSpacing === 'normal') ? { paragraphSpacing: 'source' } : {};
    const sourceFidelityOptions = ['docx', 'odt', 'rtf'].includes(ext) || HWP_EXTENSIONS.has(ext)
        ? { preserveSourcePageSetup: true, preserveSourceTypography: true, renderDocumentTitle: hwpTitle,
            // 제목 크기는 ‘설정 우선’에서만 앱의 제목 스타일을 따른다.
            ...(HWP_EXTENSIONS.has(ext) ? { paragraphSpacing: 'source', preserveSourceFonts: policy !== 'app' } : { ...sourceSpacing, ...(policy === 'app' ? {} : { headingStyle: 'source' }) }) }
        : {};
    if (policy === 'app' || !hasSourceFormatting(ext)) {
        return {
            showHorizontalRules: state.showHorizontalRules,
            paragraphSpacing: state.paragraphSpacing,
            headingStyle: state.headingStyle,
            tableStyle: state.tableStyle,
            linkStyle: state.linkStyle,
            imageMaxWidth: state.imageMaxWidth,
            imageAlign: state.imageAlign,
            pageNumber: state.pageNumber,
            ...sourceFidelityOptions,
        };
    }
    if (policy === 'balanced') {
        return {
            showHorizontalRules: state.showHorizontalRules,
            paragraphSpacing: state.paragraphSpacing,
            headingStyle: 'standard',
            tableStyle: 'standard',
            linkStyle: state.linkStyle,
            imageMaxWidth: state.imageMaxWidth,
            imageAlign: state.imageAlign,
            pageNumber: state.pageNumber,
            ...sourceFidelityOptions,
        };
    }
    // 원본 우선(source): IR에 이미 포함된 단락 정렬·글자색·이미지 위치를 그대로 쓴다.
    // imageAlign 미지정 → hwpx.js 기본값(center) 사용, imgBlock.align이 있으면 그게 우선.
    return {
        showHorizontalRules: state.showHorizontalRules,
        paragraphSpacing: 'compact',
        headingStyle: 'standard',
        tableStyle: 'standard',
        linkStyle: 'blue',
        imageMaxWidth: 100,
        pageNumber: state.pageNumber,
        ...sourceFidelityOptions,
    };
}

/** 결과 영역 숨기기 및 내용 초기화 */
function hideResult() {
    const area = document.getElementById('result-area');
    if (area) {
        area.style.display = 'none';
        area.innerHTML = '';
    }
    const ind = document.getElementById('dl-indicator');
    if (ind) ind.hidden = true;
    const summary = document.getElementById('workspace-run-summary');
    if (summary) { summary.hidden = true; summary.replaceChildren(); }
}

function triggerDownload(url, fileName) {
    // 다운로드 준비 인디케이터 표시 → 브라우저 다운로드 다이얼로그 나타나기 전 대기 시각화
    const ind = document.getElementById('dl-indicator');
    if (ind) {
        ind.hidden = false;
        setTimeout(() => { ind.hidden = true; }, 2800);
    }

    const a = document.createElement('a');
    a.href = url;
    a.download = normalizeHwpxFileName(fileName);
    a.type = 'application/hwp+zip';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function triggerFileDownload(url, fileName, mimeType = '') {
    const a = document.createElement('a');
    a.href = url;
    a.download = String(fileName || 'download').trim() || 'download';
    if (mimeType) a.type = mimeType;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function normalizeHwpxFileName(fileName) {
    const base = String(fileName || 'document.hwpx').trim() || 'document.hwpx';
    return base.toLowerCase().endsWith('.hwpx') ? base : base.replace(/\.[^.]+$/, '') + '.hwpx';
}

function ensureHwpxBlob(blob) {
    if (!blob) return blob;
    if (blob.type === 'application/hwp+zip') return blob;
    return new Blob([blob], { type: 'application/hwp+zip' });
}

function revokeDownloadUrl() {
    if (state.downloadUrl) {
        URL.revokeObjectURL(state.downloadUrl);
        state.downloadUrl = null;
    }
}

/** 단일/배치 모든 결과 Blob URL을 해제한다. 초기화·재변환·파일 교체 때만 부른다. */
function revokeAllQueueUrls() {
    revokeDownloadUrl();
    for (const item of state.queue) {
        if (item.url) {
            URL.revokeObjectURL(item.url);
            item.url = null;
        }
    }
    // 역방향(HWP) 내보내기로 만든 URL도 같은 시점에 정리한다
    if (Array.isArray(state.hwpExportUrls)) {
        for (const url of state.hwpExportUrls) URL.revokeObjectURL(url);
        state.hwpExportUrls = [];
    }
}

function syncMarginInputs() {
    for (const side of ['top', 'bottom', 'left', 'right', 'header', 'footer']) {
        const el = document.getElementById(`margin-${side}`);
        if (!el) continue;
        const val = parseFloat(el.value);
        if (isNaN(val)) {
            el.value = state.pageMargins[side];
            continue;
        }
        const max = (side === 'header' || side === 'footer') ? 30 : 60;
        state.pageMargins[side] = Math.max(0, Math.min(max, val));
        el.value = state.pageMargins[side];
    }
    updateMarginPreview();
}

function applyOrientationUi(orientation) {
    const landscape = orientation === 'landscape';
    document.querySelectorAll('.seg-btn[data-orient]').forEach(btn => {
        const active = (btn.dataset.orient === 'landscape') === landscape;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
}

function applyGovDocUi(on) {
    document.querySelectorAll('.seg-btn[data-gov-doc]').forEach(btn => {
        const active = (btn.dataset.govDoc === 'on') === !!on;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
}

function applyHrDisplayUi(show) {
    document.querySelectorAll('.seg-btn[data-hr-display]').forEach(btn => {
        const active = (btn.dataset.hrDisplay === 'show') === !!show;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
}

function updateMarginPreview() {
    const paper = document.querySelector('.margin-paper');
    if (!paper) return;
    const base = PREVIEW_PAPER_MM[state.paperSize] || PREVIEW_PAPER_MM.A4;
    const widthMm = state.orientation === 'landscape' ? base.height : base.width;
    const heightMm = state.orientation === 'landscape' ? base.width : base.height;
    const m = state.pageMargins || {};
    const pct = (value, total, minPct, maxPct) => {
        const n = Math.max(0, Math.min(total * 0.45, Number(value) || 0));
        return `${Math.max(minPct, Math.min(maxPct, (n / total) * 100)).toFixed(2)}%`;
    };
    const contentHeightMm = Math.max(1, heightMm - (Number(m.top) || 0) - (Number(m.bottom) || 0));
    paper.style.setProperty('--margin-paper-ratio', `${widthMm} / ${heightMm}`);
    paper.style.setProperty('--margin-paper-width', state.orientation === 'landscape' ? '190px' : '150px');
    paper.style.setProperty('--margin-preview-top', pct(m.top, heightMm, 2.4, 26));
    paper.style.setProperty('--margin-preview-right', pct(m.right, widthMm, 2.6, 28));
    paper.style.setProperty('--margin-preview-bottom', pct(m.bottom, heightMm, 2.4, 26));
    paper.style.setProperty('--margin-preview-left', pct(m.left, widthMm, 2.6, 28));
    paper.style.setProperty('--margin-preview-header', pct(m.header, contentHeightMm, 3.2, 30));
    paper.style.setProperty('--margin-preview-footer', pct(m.footer, contentHeightMm, 3.2, 30));
}

// ─────────────────────────────────────────────────────────────────────────
// [진행률 표시]
// ─────────────────────────────────────────────────────────────────────────

// 진행률 대비 남은 시간 추정 — 변환 시작 시각과 직전 갱신 시각을 기준으로 잡음
let _progressStartedAt = 0;
let _progressLastEtaUpdate = 0;

function resetProgressEta() {
    _progressStartedAt = performance.now();
    _progressLastEtaUpdate = 0;
    const eta = document.getElementById('progress-eta');
    if (eta) eta.textContent = '';
}

/** 진행률 바와 퍼센트 텍스트 업데이트 + 남은 시간 추정치 갱신 */
function setProgress(pct) {
    const clamped = Math.min(100, pct);
    const bar  = document.getElementById('progress-bar');
    const text = document.getElementById('progress-pct');
    if (bar)  bar.style.width = clamped + '%';
    if (text) text.textContent = Math.round(clamped) + '%';
    setProgressValue(pct);
    updateProgressEta(clamped);
}

/**
 * 남은 시간을 "경과시간 × (100-진행률)/진행률"로 추정해 표시한다. 초반(진행률이 낮을 때)은
 * 추정이 부정확하므로 일정 진행률(8%) 이상에서만 보여주고, 완료 직전에는 감춘다.
 * 표시가 매 프레임 깜빡이지 않도록 200ms 이상 지난 뒤에만 갱신한다.
 */
function updateProgressEta(pct) {
    const eta = document.getElementById('progress-eta');
    if (!eta || !_progressStartedAt) return;
    if (pct <= 0 || pct >= 99) { eta.textContent = ''; return; }
    const now = performance.now();
    if (now - _progressLastEtaUpdate < 200) return;
    _progressLastEtaUpdate = now;

    const elapsedSec = (now - _progressStartedAt) / 1000;
    if (pct < 8 || elapsedSec < 0.4) { eta.textContent = '예상 시간 계산 중...'; return; }

    const remainingSec = Math.max(0, elapsedSec * (100 - pct) / pct);
    if (remainingSec < 1.5) { eta.textContent = '거의 완료...'; return; }
    eta.textContent = remainingSec >= 60
        ? `약 ${Math.ceil(remainingSec / 60)}분 남음`
        : `약 ${Math.ceil(remainingSec)}초 남음`;
}

function setProgressValue(pct) {
    const wrap = document.querySelector('.progress-wrap');
    if (wrap) wrap.setAttribute('aria-valuenow', String(Math.min(100, pct)));
}

/** 상태 텍스트 업데이트 */
function setStatusText(msg) {
    const el = document.getElementById('status-text');
    if (el) el.textContent = msg;
}

function setProgressPanelState(stateName) {
    const panel = document.querySelector('.progress-panel');
    const empty = document.getElementById('progress-empty');
    if (!panel) return;

    panel.hidden = stateName === 'empty' || stateName === 'ready';
    panel.classList.remove('is-empty', 'is-ready', 'is-converting', 'is-success', 'is-warning', 'is-error');
    panel.classList.add(`is-${stateName}`);

    if (stateName !== 'converting') {
        const eta = document.getElementById('progress-eta');
        if (eta) eta.textContent = '';
    }

    const copy = {
        empty: ['파일을 선택하면 변환 준비 상태가 표시됩니다.', '아직 진행 중인 변환이 없습니다.'],
        ready: ['기본 옵션을 확인한 뒤 변환을 시작하세요.', '진행률은 변환 버튼을 누르면 표시됩니다.'],
        converting: ['변환 중입니다.', '파일 분석, HWPX 생성, 구조 검증을 순서대로 진행합니다.'],
        success: ['변환이 완료되었습니다.', '결과를 확인하거나 HWPX 파일을 다운로드하세요.'],
        warning: ['변환은 완료되었지만 확인이 필요합니다.', '결과 카드의 구조 검증 경고를 확인하세요.'],
        error: ['변환에 실패했습니다.', '상단 알림의 오류 내용을 확인한 뒤 다시 시도하세요.'],
    }[stateName] || null;

    if (empty && copy) {
        empty.innerHTML = `<strong>${escHtml(copy[0])}</strong><span>${escHtml(copy[1])}</span>`;
    }
}


// ─────────────────────────────────────────────────────────────────────────
// [알림 표시]
// ─────────────────────────────────────────────────────────────────────────

/** 오류/경고 알림 표시 (6초 후 자동 숨김) */
function showAlert(msg) {
    const el    = document.getElementById('alert-box');
    const msgEl = document.getElementById('alert-msg');
    if (!el || !msgEl) return;

    // [버그 수정] 이전에 el.textContent로 전체를 덮으면 닫기 버튼(.alert-close)이 삭제됨
    //             msgEl(#alert-msg span)만 업데이트해야 닫기 버튼이 유지됨
    // [보안] textContent = XSS 불가 (HTML 파싱 없이 텍스트로 처리)
    msgEl.textContent = msg;
    el.style.display  = 'flex';

    // once: true → 같은 버튼에 중복 이벤트 등록 방지
    el.querySelector('.alert-close')?.addEventListener('click', hideAlert, { once: true });

    // 연속 호출 시 이전 타이머 취소 후 재설정 (누적 방지)
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(hideAlert, 6000);
}

function hideAlert() {
    const el = document.getElementById('alert-box');
    if (el) el.style.display = 'none';
}


// ─────────────────────────────────────────────────────────────────────────
// [헤더 + 내비게이션]
// ─────────────────────────────────────────────────────────────────────────

/** 스크롤 시 헤더에 그림자 효과 추가 */
function initScrollBehavior() {
    const header = document.querySelector('.site-header');
    if (!header) return;

    window.addEventListener('scroll', () => {
        header.classList.toggle('scrolled', window.scrollY > 20);
    }, { passive: true });  // passive: true = 스크롤 성능 최적화
}

/** 모바일 햄버거 메뉴 열기/닫기 */
function initMobileMenu() {
    const toggle = document.getElementById('menu-toggle');
    const nav    = document.getElementById('main-nav');
    if (!toggle || !nav) return;

    toggle.addEventListener('click', () => {
        const isOpen = nav.classList.toggle('open');
        toggle.setAttribute('aria-expanded', String(isOpen));
        toggle.setAttribute('aria-label', isOpen ? '메뉴 닫기' : '메뉴 열기');
        toggle.textContent = isOpen ? '✕' : '☰';
    });

    // 메뉴 외부 클릭 시 닫기
    document.addEventListener('click', (e) => {
        if (!nav.contains(e.target) && !toggle.contains(e.target)) {
            nav.classList.remove('open');
            toggle.setAttribute('aria-expanded', 'false');
            toggle.setAttribute('aria-label', '메뉴 열기');
            toggle.textContent = '☰';
        }
    });
}

/** 내비게이션 링크 클릭 시 부드러운 스크롤 */
function initNavLinks() {
    document.querySelectorAll('a[href^="#"]').forEach(link => {
        link.addEventListener('click', (e) => {
            const targetId = link.getAttribute('href').slice(1);
            const target   = document.getElementById(targetId);
            if (target) {
                e.preventDefault();
                // 모바일 메뉴 닫기
                document.getElementById('main-nav')?.classList.remove('open');
                const menuToggle = document.getElementById('menu-toggle');
                if (menuToggle) {
                    menuToggle.setAttribute('aria-expanded', 'false');
                    menuToggle.setAttribute('aria-label', '메뉴 열기');
                    menuToggle.textContent = '☰';
                }
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        });
    });
}


// ─────────────────────────────────────────────────────────────────────────
// [유틸리티 함수]
// ─────────────────────────────────────────────────────────────────────────

/**
 * 이벤트 루프에 제어권을 잠시 넘겨 DOM 업데이트가 화면에 반영되도록 함
 * async 파이프라인에서 UI 애니메이션이 즉시 표시되도록 하는 패턴
 */
function tick() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * 바이트 수 → 사람이 읽기 쉬운 크기 문자열 변환
 * 예) 2097152 → "2.00 MB"
 */
function formatBytes(bytes) {
    if (bytes < 1024)          return bytes + ' B';
    if (bytes < 1024 * 1024)   return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

/**
 * HTML 특수문자 이스케이프
 * [보안] innerHTML에 사용자 입력값(파일명, 경로 등)을 삽입할 때 반드시 사용
 *        미적용 시 XSS 취약점 발생 가능
 */
function escHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * 파일 확장자에 해당하는 이모지 아이콘 반환 (fallback용)
 */
function getFormatIcon(ext) {
    const map = {
        md: '📝', markdown: '📝',
        html: '🌐', htm: '🌐',
        txt: '📄', text: '📄',
        csv: '📊', xlsx: '📊', xls: '📊',
        json: '{ }',
        ipynb: '🔬',
        docx: '📘', doc: '📘',
        hwp: '🇰🇷',
        pdf: '📕',
        pptx: '📑', ppt: '📑',
        odt: '📃', rtf: '📃',
        epub: '📚',
    };
    return map[ext.toLowerCase()] || '📄';
}

/** SVG 브랜드 아이콘 img 태그 반환 — svgIcon 없으면 이모지 span fallback */
function getFormatIconHtml(ext, cls) {
    const info = getFormatInfoForExt(ext);
    const clsAttr = cls ? ` class="${escHtml(cls)}"` : '';
    if (info?.svgIcon) {
        return `<img src="${escHtml(info.svgIcon)}"${clsAttr} alt="${escHtml(ext.toUpperCase())}" aria-hidden="true">`;
    }
    return `<span${clsAttr} aria-hidden="true">${getFormatIcon(ext)}</span>`;
}


// ─────────────────────────────────────────────────────────────────────────
// [모달 초기화]
//   미리보기·업데이트 내역 모달의 열기/닫기·탭 이벤트 등록
// ─────────────────────────────────────────────────────────────────────────
function getModalFocusable(modal) {
    return Array.from(modal.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => !el.hidden && el.getClientRects().length > 0);
}

function openModal(modal) {
    if (!modal) return;
    const active = document.querySelector('.modal-overlay.open');
    if (active && active !== modal) closeModal(active, false);
    modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modal.classList.add('open');
    document.body.classList.add('modal-open');
    requestAnimationFrame(() => {
        const focusTarget = getModalFocusable(modal)[0] || modal;
        if (focusTarget === modal && !modal.hasAttribute('tabindex')) modal.setAttribute('tabindex', '-1');
        focusTarget.focus({ preventScroll: true });
    });
}

function closeModal(modal, restoreFocus = true) {
    if (!modal || !modal.classList.contains('open')) return;
    modal.classList.remove('open');
    if (!document.querySelector('.modal-overlay.open')) document.body.classList.remove('modal-open');
    if (restoreFocus && modalReturnFocus?.isConnected) modalReturnFocus.focus({ preventScroll: true });
    if (restoreFocus) modalReturnFocus = null;
}

function initModals() {
    // 닫기 버튼
    document.getElementById('close-preview')?.addEventListener('click', closePreview);
    document.getElementById('close-changelog')?.addEventListener('click', closeChangelog);
    document.getElementById('close-env-guide')?.addEventListener('click', closeEnvGuide);
    document.getElementById('close-font-guide')?.addEventListener('click', closeFontGuide);
    document.getElementById('close-onboarding-guide')?.addEventListener('click', closeOnboardingGuide);
    document.getElementById('close-advanced-guide')?.addEventListener('click', closeAdvancedGuide);
    document.getElementById('recheck-fonts-btn')?.addEventListener('click', () => renderFontGuide());
    document.getElementById('onboarding-done')?.addEventListener('click', closeOnboardingGuide);
    document.getElementById('onboarding-open-advanced')?.addEventListener('click', () => {
        markOnboardingSeen();
        closeModal(document.getElementById('onboarding-guide-modal'), false);
        document.getElementById('open-help')?.focus({ preventScroll: true });
        showAdvancedGuide();
    });

    // 업데이트 내역 열기 버튼 (관리자 모드에서만 활성)
    document.getElementById('open-changelog')?.addEventListener('click', (e) => {
        if (!isAdminMode()) {
            e.preventDefault();
            showToast('<strong>관리자 전용</strong> <span>관리자 모드에서만 업데이트 내역을 볼 수 있습니다.</span>');
            return;
        }
        showChangelog();
    });
    document.getElementById('open-help')?.addEventListener('click', showOnboardingGuide);
    document.getElementById('open-env-guide')?.addEventListener('click', showEnvGuide);
    document.getElementById('open-font-guide')?.addEventListener('click', showFontGuide);
    document.getElementById('open-rhwp-precise')?.addEventListener('click', loadRhwpPrecise);

    // 오버레이 바깥 클릭으로 닫기
    document.getElementById('preview-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closePreview();
    });
    document.getElementById('changelog-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeChangelog();
    });
    document.getElementById('env-guide-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeEnvGuide();
    });
    document.getElementById('font-guide-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeFontGuide();
    });
    document.getElementById('onboarding-guide-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeOnboardingGuide();
    });
    document.getElementById('advanced-guide-modal')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeAdvancedGuide();
    });

    // ESC: 모달이 열려 있으면 닫고, 아니면 입력 포커스·포맷 안내만 닫는다(작업물은 유지)
    document.addEventListener('keydown', (e) => {
        const open = document.querySelector('.modal-overlay.open');
        if (e.key === 'Tab' && open) {
            const focusable = getModalFocusable(open);
            if (!focusable.length) {
                e.preventDefault();
                open.focus();
            } else {
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
            return;
        }
        if (e.key !== 'Escape') return;
        const modalOpen = !!open;
        if (modalOpen) {
            e.preventDefault();
            closeModal(open);
            return;   // 모달을 닫은 경우엔 초기화하지 않음
        }
        const ae = document.activeElement;
        const typing = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
        if (typing) { ae.blur(); return; }   // 입력 중이면 포커스 해제만
        // 작업물(파일·입력 글·결과)은 Esc로 지우지 않는다. 초기화는 초기화 버튼에서만 한다.
        closeFormatPanels();
    });

    // 체인지로그 탭 전환
    document.querySelectorAll('.changelog-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.changelog-tab').forEach(t => {
                t.classList.remove('active');
                t.setAttribute('aria-selected', 'false');
            });
            tab.classList.add('active');
            tab.setAttribute('aria-selected', 'true');
            renderChangelogContent(tab.dataset.tab);
        });
    });

    document.querySelectorAll('.help-tab').forEach((tab, index) => {
        tab.addEventListener('click', () => activateHelpTab(tab.dataset.helpTab));
        tab.addEventListener('keydown', (e) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
            e.preventDefault();
            const tabs = Array.from(document.querySelectorAll('.help-tab'));
            let nextIndex = index;
            if (e.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
            if (e.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
            if (e.key === 'Home') nextIndex = 0;
            if (e.key === 'End') nextIndex = tabs.length - 1;
            const nextTab = tabs[nextIndex];
            activateHelpTab(nextTab.dataset.helpTab);
            nextTab.focus();
        });
    });
    initHelpDetailDemo();

    document.querySelectorAll('.env-tab').forEach((tab, index) => {
        tab.addEventListener('click', () => activateEnvTab(tab.dataset.envTab));
        tab.addEventListener('keydown', (e) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
            e.preventDefault();
            const tabs = Array.from(document.querySelectorAll('.env-tab'));
            let nextIndex = index;
            if (e.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
            if (e.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
            if (e.key === 'Home') nextIndex = 0;
            if (e.key === 'End') nextIndex = tabs.length - 1;
            const nextTab = tabs[nextIndex];
            activateEnvTab(nextTab.dataset.envTab);
            nextTab.focus();
        });
    });
}

function closePreview() {
    closeModal(document.getElementById('preview-modal'));
}

function closeChangelog() {
    closeModal(document.getElementById('changelog-modal'));
}

function markOnboardingSeen() {
    try {
        localStorage.setItem(ONBOARDING_SEEN_KEY, '1');
    } catch (e) {
        // localStorage 차단 환경에서는 현재 세션에서만 안내가 닫힙니다.
    }
}

/**
 * 첫 방문 안내.
 *
 * 예전에는 700ms 뒤에 안내 모달을 자동으로 띄웠다. 그러면 처음 온 사람이
 * 히어로도 드롭존도 보기 전에 모달부터 치우게 된다. 이 저장소의 UX 불변식은
 * "첫 화면의 주 행동은 드롭존이고, 보조 안내가 그보다 먼저 시선을 빼앗지
 * 않는다"인데, 모달은 버튼보다 더 강하게 시선을 빼앗으므로 그 규칙을 정면으로
 * 어긴다. 게다가 히어로가 무엇을 하는 도구인지 이미 설명하고, 3단계 안내도
 * 페이지 안에 그대로 있어서 모달이 하던 말은 중복이다.
 *
 * 그래서 막지 않고 가리키기만 한다 — 도움말 버튼에 점을 하나 붙인다.
 * 필요한 사람은 누르고, 바로 변환하려는 사람은 방해받지 않는다.
 */
function maybeShowOnboardingGuide() {
    try {
        if (localStorage.getItem(ONBOARDING_SEEN_KEY) === '1') return;
    } catch (e) {
        return;
    }
    document.getElementById('open-help')?.classList.add('has-nudge');
}

/** 도움말을 봤거나 변환을 시작하면 첫 방문 표시를 거둔다. */
function clearOnboardingNudge() {
    const btn = document.getElementById('open-help');
    if (!btn?.classList.contains('has-nudge')) return; // 매번 localStorage를 쓰지 않는다
    btn.classList.remove('has-nudge');
    markOnboardingSeen();
}

function activateHelpTab(name = 'usage') {
    const selected = ['usage', 'detail', 'shortcuts'].includes(name) ? name : 'usage';
    document.querySelectorAll('.help-tab').forEach(tab => {
        const active = tab.dataset.helpTab === selected;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.help-panel').forEach(panel => {
        const active = panel.id === `help-panel-${selected}`;
        panel.classList.toggle('active', active);
        panel.hidden = !active;
    });
}

function activateEnvTab(name = 'pc') {
    const selected = ['pc', 'mobile', 'install', 'privacy'].includes(name) ? name : 'pc';
    document.querySelectorAll('.env-tab').forEach(tab => {
        const active = tab.dataset.envTab === selected;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.env-panel').forEach(panel => {
        const active = panel.id === `env-panel-${selected}`;
        panel.classList.toggle('active', active);
        panel.hidden = !active;
    });
}

// 도움말 '세부 설정' 탭의 인터랙티브 미리보기: 칩 클릭 → 미리보기 doc의 data-* 속성만 바꾸고
// 실제 시각 변화는 CSS가 담당한다(실 HWPX 렌더러가 아닌 효과 데모).
function initHelpDetailDemo() {
    const demo = document.getElementById('detail-demo');
    const doc = document.getElementById('detail-demo-doc');
    if (!demo || !doc) return;
    demo.querySelectorAll('.detail-demo-chips').forEach(group => {
        const key = group.dataset.demoKey;
        group.addEventListener('click', (e) => {
            const chip = e.target.closest('.detail-demo-chip');
            if (!chip) return;
            group.querySelectorAll('.detail-demo-chip').forEach(c => c.classList.remove('is-active'));
            chip.classList.add('is-active');
            if (key) doc.dataset[key] = chip.dataset.demoVal;
        });
    });
}

function showOnboardingGuide() {
    clearOnboardingNudge();
    activateHelpTab('usage');
    openModal(document.getElementById('onboarding-guide-modal'));
}

function closeOnboardingGuide() {
    markOnboardingSeen();
    closeModal(document.getElementById('onboarding-guide-modal'));
}

function showAdvancedGuide() {
    openModal(document.getElementById('advanced-guide-modal'));
}

function closeAdvancedGuide() {
    closeModal(document.getElementById('advanced-guide-modal'));
}

function showShortcuts() {
    activateHelpTab('shortcuts');
    openModal(document.getElementById('onboarding-guide-modal'));
}

function closeShortcuts() {
    closeOnboardingGuide();
}

// 헤더 '지원 환경' 버튼 — PC/모바일 지원, 설치, 로컬 처리 안내를 탭 4개로 통합한 모달
function showEnvGuide() {
    activateEnvTab('pc');
    openModal(document.getElementById('env-guide-modal'));
}

function closeEnvGuide() {
    closeModal(document.getElementById('env-guide-modal'));
}


// ─────────────────────────────────────────────────────────────────────────
// [변환기 섹션 통합 드롭 영역]
//   히어로 드롭존과 달리 옵션 패널 상단에 위치 — 클릭·드래그 모두 지원
//   파일 선택 시 .has-file 클래스로 상태 전환 (updateDropZoneUI에서 처리)
// ─────────────────────────────────────────────────────────────────────────
function initConverterDropArea() {
    const area      = document.getElementById('converter-drop-area');
    const fileInput = document.getElementById('file-input');
    if (!area || !fileInput) return;

    area.addEventListener('click', () => openFilePicker());
    area.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openFilePicker();
        }
    });
    area.addEventListener('dragover', e => {
        e.preventDefault();
        area.classList.add('drag-over');
    });
    area.addEventListener('dragleave', e => {
        if (!area.contains(e.relatedTarget)) area.classList.remove('drag-over');
    });
    area.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        area.classList.remove('drag-over');
        handleFileList(e.dataTransfer?.files);
    });
}

// ─────────────────────────────────────────────────────────────────────────
// [공용 토스트 안내]
// ─────────────────────────────────────────────────────────────────────────
/**
 * 화면 하단 중앙 토스트 안내.
 * 한 번에 하나만 표시되며 닫기 버튼·자동 제거를 제공한다.
 * [보안] 내부 호출 전용 — 신뢰된 HTML 문자열만 전달할 것(사용자 입력 금지).
 * @param {string} html      토스트 본문 HTML (보통 <strong>·<span> 사용)
 * @param {object} [opts]    { timeout }  자동 제거(ms), 0이면 수동 닫기만
 */
function showToast(html, { timeout = 4000 } = {}) {
    document.getElementById('app-toast')?.remove();
    clearTimeout(showToast._timer);

    const toast = document.createElement('div');
    toast.id        = 'app-toast';
    toast.className = 'app-toast';
    toast.setAttribute('role', 'status');
    // eslint-disable-next-line no-unsanitized/property -- callers pass static strings or escHtml()-wrapped values; see showToast call sites
    toast.innerHTML = `${html}<button class="app-toast-close" aria-label="닫기">✕</button>`;
    // 빈 상태로 먼저 붙인 뒤 내용을 넣어야 화면낭독기가 새 알림으로 읽는다.
    const toastHtml = toast.innerHTML;
    toast.replaceChildren();
    document.body.appendChild(toast);
    // eslint-disable-next-line no-unsanitized/property -- 바로 위에서 만든 같은 문자열을 되돌린다
    toast.innerHTML = toastHtml;

    const close = () => { clearTimeout(showToast._timer); toast.remove(); };
    toast.querySelector('.app-toast-close').addEventListener('click', close);
    if (timeout > 0) showToast._timer = setTimeout(close, timeout);
    requestAnimationFrame(() => toast.classList.add('app-toast--show'));
    return toast;
}

/** 결과를 한 번이라도 내려받았으면 표시한다. 닫기 전 확인에서 쓴다. */
function markDownloaded(items = state.queue) {
    for (const item of items) item.downloaded = true;
}

/** 닫으면 사라지는 작업이 있는가 — 변환 중, 받지 않은 결과, 저장되지 않은 입력 글. */
function hasUnsavedWork() {
    if (state.isConverting) return true;
    if (state.queue.some(item => item.blob && !item.downloaded)) return true;
    const text = document.getElementById('paste-input')?.value || '';
    const converted = state.queue.some(item => item.blob && item.downloaded);
    const drafted = !!document.getElementById('paste-draft-enabled')?.checked;
    return !!text.trim() && !converted && !drafted;
}

function initUnsavedWorkGuard() {
    window.addEventListener('beforeunload', event => {
        if (!hasUnsavedWork()) return;
        event.preventDefault();
        event.returnValue = '';   // 구형 브라우저 호환
    });
}

function initResetButton() {
    const btn = document.getElementById('reset-btn');
    if (!btn) return;
    btn.addEventListener('click', resetConverterState);
}

function initAdminModeUi() {
    const btn = document.getElementById('open-changelog');
    if (!btn) return;
    const admin = isAdminMode();
    btn.classList.toggle('is-admin-enabled', admin);
    btn.dataset.adminEnabled = String(admin);
    btn.title = admin ? '업데이트 내역 보기' : '관리자 전용 기능입니다';
    btn.setAttribute('aria-label', admin ? '업데이트 내역 보기' : '버전 정보');
    document.querySelectorAll('.admin-only-tab').forEach(t => { t.hidden = !admin; });
}


// ─────────────────────────────────────────────────────────────────────────
// [테마 (다크/라이트)]
//   <head> 인라인 스크립트가 첫 페인트 전에 html[data-theme]를 이미 설정한다(FOUC 방지).
//   여기서는 토글 버튼·Shift+D 단축키·시스템 변경 동기화와 버튼/메타 UI 갱신만 담당.
//   저장 키: tohwpx_theme ('dark'|'light'). 저장값이 없으면 시스템 설정(prefers-color-scheme)을 따른다.
//   ※ 테마는 전역 환경설정이므로 변환 옵션 초기화(↺)에는 일부러 포함하지 않는다.
// ─────────────────────────────────────────────────────────────────────────
const THEME_KEY = 'tohwpx_theme';

function systemPrefersDark() {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

/** 현재 적용 중인(해석된) 테마 — 저장된 명시적 선택 우선, 없으면 시스템 */
function getResolvedTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'dark' || stored === 'light') return stored;
    return systemPrefersDark() ? 'dark' : 'light';
}

/** data-theme 속성 + 토글 버튼 + theme-color 메타를 한 번에 적용 */
function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    updateThemeToggleUI(theme);
    updateThemeColorMeta(theme);
}

function updateThemeToggleUI(theme) {
    const btn = document.getElementById('theme-toggle');
    if (!btn) return;
    const isDark = theme === 'dark';
    const icon  = document.getElementById('theme-toggle-icon');
    const label = document.getElementById('theme-toggle-label');
    // 아이콘/라벨은 "지금 누르면 전환될 방향"을 안내한다.
    const _moonSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    const _sunSvg  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"/><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"/><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"/></svg>';
    // 두 SVG는 위에서 정의한 고정 리터럴이며 사용자 입력을 포함하지 않는다.
    // eslint-disable-next-line no-unsanitized/property
    if (icon)  icon.innerHTML = isDark ? _sunSvg : _moonSvg;
    if (label) label.textContent = isDark ? '라이트' : '다크';
    btn.setAttribute('aria-pressed', String(isDark));
    btn.setAttribute('aria-label', isDark ? '라이트 모드 켜기' : '다크 모드 켜기');
}

function updateThemeColorMeta(theme) {
    const meta = document.getElementById('theme-color-meta');
    if (!meta) return;
    // 라이트는 To HWPX 전용 제이드 primary, 다크는 헤더 표면색에 맞춘다.
    meta.setAttribute('content', theme === 'dark' ? '#121817' : '#146c63');
}

/** 토글: 현재 해석된 테마의 반대로 전환하고 명시적으로 저장 */
function toggleTheme() {
    const next = getResolvedTheme() === 'dark' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
}

function initTheme() {
    // 인라인 스크립트가 data-theme를 이미 설정했으므로 여기선 버튼/메타만 동기화.
    applyTheme(getResolvedTheme());

    const btn = document.getElementById('theme-toggle');
    if (btn) btn.addEventListener('click', toggleTheme);

    // 저장된 명시적 선택이 없을 때만 OS 테마 변경을 실시간 반영한다.
    if (window.matchMedia) {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        const onChange = () => {
            if (!localStorage.getItem(THEME_KEY)) {
                applyTheme(systemPrefersDark() ? 'dark' : 'light');
            }
        };
        if (mq.addEventListener)  mq.addEventListener('change', onChange);
        else if (mq.addListener)  mq.addListener(onChange);   // 구형 사파리 폴백
    }
}

// 본문 서식 세그먼트 버튼의 활성 표시를 숨김 select 값에 맞춘다(초기 로드·리셋 후 호출).
function syncDetailSegButtons() {
    document.querySelectorAll('.detail-field .seg-btn[data-seg-for]').forEach(btn => {
        const sel = document.getElementById(btn.dataset.segFor);
        if (!sel) return;
        btn.classList.toggle('is-active', sel.value === btn.dataset.segValue);
    });
}

// 정책별 안내 노트 표시 + 원본 우선일 때만 본문 고급 서식 섹션 숨김.
function applyStylePolicyUi(policy = state.stylePolicy) {
    const note = document.getElementById('detail-source-note');
    if (note) {
        note.hidden = false;
        const NOTES = {
            source:   '<strong>원본 우선</strong> — DOCX·ODT·RTF의 문단 간격과 들여쓰기, 제목 크기, DOCX·ODT·RTF·HTML·XLSX의 단락 정렬, 글자 색상·강조(굵게·기울임·밑줄), 이미지 위치, 표 셀 배경이 원본 그대로 반영됩니다. 세부 설정은 MD·TXT·CSV·JSON에만 적용됩니다.',
            balanced: '<strong>혼합</strong> — 문단 간격·링크·이미지는 아래 설정을 따르고, 제목 크기와 표 스타일은 원본 서식을 유지합니다. DOCX·ODT·RTF의 문단 간격은 ‘기본’이면 원본을 따르고, ‘작게’나 ‘크게’를 고르면 그 값을 씁니다. MD·TXT·CSV·JSON은 아래 설정을 그대로 적용합니다.',
            app:      '<strong>설정 우선</strong> — 아래 세부 설정이 원본 서식보다 강하게 적용됩니다. DOCX·ODT·RTF·HTML·XLSX도 아래 설정대로 변환됩니다.',
        };
        // eslint-disable-next-line no-unsanitized/property -- static trusted strings, no user input
        note.innerHTML = NOTES[policy] ?? NOTES.source;
    }
    const detailSection = document.querySelector('.document-detail-settings');
    if (detailSection) detailSection.hidden = policy === 'source';
}

/** "더 알아보기" 포맷 탭이 열려 있으면 버튼(active/aria-selected)과 패널을 함께 닫는다. */
function closeFormatPanels() {
    document.querySelectorAll('.format-tab.active').forEach(tab => {
        tab.classList.remove('active');
        tab.setAttribute('aria-selected', 'false');
    });
    document.querySelectorAll('.format-panel.active').forEach(panel => {
        panel.classList.remove('active');
    });
}

function resetConverterState() {
    resetComparePage();
    resetFormPage();
    clearSelectedFile();
    hideAlert();

    closeFormatPanels();

    // 직접 입력 내용·모드 초기화 → 파일 업로드 모드로 복귀
    const pasteInputEl = document.getElementById('paste-input');
    const pasteNameEl  = document.getElementById('paste-name');
    if (pasteInputEl) pasteInputEl.value = '';
    if (pasteNameEl)  pasteNameEl.value = '';
    window.clearTimeout(pasteDraftTimer);
    deleteDirectInputDraft().catch(() => {});
    pasteFormatLocked = false;
    lastPasteDetection = null;
    pendingRichClipboardHtml = '';
    hidePasteDraftRecovery();
    updateDirectInputEditorState();
    updatePasteDiagnostics();
    renderPasteFormatRecommendation();
    if (state.inputMode !== 'upload') setInputMode('upload');

    state.docType = 'plain';
    state.customTitle = '';
    state.docSummary = '';
    state.docKeywords = '';
    state.templateHeaderBg = null;
    for (const id of ['doc-summary', 'doc-keywords']) {
        const el = document.getElementById(id);
        if (el) el.value = '';
    }
    const templateNote = document.getElementById('template-import-note');
    if (templateNote) templateNote.textContent = TEMPLATE_HINT;
    state.titleSource = 'heading';
    state.docFont = '휴먼명조';
    state.fontSize = 12;
    state.paperSize = 'A4';
    state.orientation = 'portrait';
    state.lineSpacing = 160;
    state.showHorizontalRules = false;
    state.paragraphSpacing = 'normal';
    state.headingStyle = 'standard';
    state.tableStyle = 'standard';
    state.linkStyle = 'blue';
    state.imageMaxWidth = 100;
    state.imageAlign = 'center';
    state.pageNumber = 'none';
    state.titleBodyPolicy = 'remove';
    state.stylePolicy = 'balanced';
    state.pageMargins = { top: 10, bottom: 10, left: 20, right: 20, header: 10, footer: 10 };
    state.autoDownload = true;

    for (const key of [
        'tohwpx_font', 'tohwpx_fontSize', 'tohwpx_paperSize', 'tohwpx_autoDownload',
        'tohwpx_orientation', 'tohwpx_lineSpacing', 'tohwpx_showHorizontalRules',
        'tohwpx_paragraphSpacing', 'tohwpx_headingStyle', 'tohwpx_tableStyle',
        'tohwpx_linkStyle', 'tohwpx_imageMaxWidth', 'tohwpx_imageAlign', 'tohwpx_titleBodyPolicy',
        'tohwpx_stylePolicy', 'tohwpx_pageNumber', 'tohwpx_govDocIndent'
    ]) {
        localStorage.removeItem(key);
    }

    const docFont = document.getElementById('doc-font');
    const fontSize = document.getElementById('font-size');
    const paperSize = document.getElementById('paper-size');
    const lineSpacing = document.getElementById('line-spacing');
    const paragraphSpacing = document.getElementById('paragraph-spacing');
    const stylePolicy = document.getElementById('style-policy');
    const headingStyle = document.getElementById('heading-style');
    const tableStyle = document.getElementById('table-style');
    const linkStyle = document.getElementById('link-style');
    const imageMaxWidth = document.getElementById('image-max-width');
    const imageAlign = document.getElementById('image-align');
    const pageNumber = document.getElementById('page-number');
    const titleBodyPolicy = document.getElementById('title-body-policy');
    const autoDownload = document.getElementById('auto-download');
    const plainRadio = document.querySelector('input[name="doc-type"][value="plain"]');
    if (plainRadio) plainRadio.checked = true;
    applyTitleSourceUi('heading');
    if (docFont) docFont.value = '휴먼명조';
    if (fontSize) fontSize.value = '12';
    if (paperSize) paperSize.value = 'A4';
    if (lineSpacing) lineSpacing.value = '160';
    if (paragraphSpacing) paragraphSpacing.value = 'normal';
    if (stylePolicy) stylePolicy.value = 'balanced';
    if (headingStyle) headingStyle.value = 'standard';
    if (tableStyle) tableStyle.value = 'standard';
    if (linkStyle) linkStyle.value = 'blue';
    if (imageMaxWidth) imageMaxWidth.value = '100';
    if (imageAlign) imageAlign.value = 'center';
    if (pageNumber) pageNumber.value = 'none';
    if (titleBodyPolicy) titleBodyPolicy.value = 'remove';
    if (autoDownload) autoDownload.checked = true;
    syncAutoDownloadUi();
    syncDetailSegButtons();
    applyStylePolicyUi('source');

    for (const [side, value] of Object.entries(state.pageMargins)) {
        const el = document.getElementById(`margin-${side}`);
        if (el) el.value = value;
    }
    applyOrientationUi('portrait');
    applyHrDisplayUi(false);
    state.govDocIndent = false;
    applyGovDocUi(false);
    updateMarginPreview();
    updateAdvancedSettingsSummary();
    syncStylePresetUi();
    updateConvertButton(false);
    showToast('<strong>↺ 초기화 완료</strong> <span>선택 파일과 변환 옵션을 기본값으로 되돌렸습니다.</span>');
    requestAnimationFrame(() => window.scrollTo({ top: 0, left: 0, behavior: 'smooth' }));
}


// ─────────────────────────────────────────────────────────────────────────
// [rhwp 뷰어 클라이언트]
//   외부 rhwp iframe이 postMessage API에 응답하는 경우에만 사용한다.
//   응답하지 않으면 openPreview()가 내장 HWPX 구조 미리보기로 전환한다.
// ─────────────────────────────────────────────────────────────────────────
class RhwpEditorClient {
    constructor(iframeEl) {
        this._iframe  = iframeEl;
        this._pending = new Map();
        this._reqId   = 0;
        window.addEventListener('message', e => this._onMessage(e));
    }

    _onMessage(e) {
        if (e.source !== this._iframe.contentWindow) return;
        if (!e.data || e.data.type !== 'rhwp-response' || e.data.id == null) return;
        const cb = this._pending.get(e.data.id);
        if (!cb) return;
        this._pending.delete(e.data.id);
        e.data.error ? cb.reject(new Error(e.data.error)) : cb.resolve(e.data.result);
    }

    _send(method, params = {}, timeoutMs = 10000) {
        const id = ++this._reqId;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject });
            // The rhwp iframe is sandboxed without allow-same-origin, so its
            // effective origin is opaque ("null"). Keep targetOrigin "*" but
            // accept responses only from iframe.contentWindow in _onMessage().
            this._iframe.contentWindow.postMessage(
                { type: 'rhwp-request', id, method, params }, '*'
            );
            setTimeout(() => {
                if (this._pending.has(id)) {
                    this._pending.delete(id);
                    reject(new Error(`rhwp timeout: ${method}`));
                }
            }, timeoutMs);
        });
    }

    // WASM 로드 완료까지 최대 15초(30회 × 500ms) 대기
    // rhwp 내부 API: 'ready' 메서드로 준비 확인
    async waitReady() {
        for (let i = 0; i < 30; i++) {
            try {
                const ok = await this._send('ready', {}, 1500);
                if (ok) return;
            } catch (_) {
                await new Promise(r => setTimeout(r, 500));
            }
        }
        throw new Error('rhwp 뷰어가 응답하지 않습니다 (WASM 로드 실패)');
    }

    // 반환값: { pageCount: number }
    async loadFile(buf, fileName = 'document.hwpx') {
        const bytes = buf instanceof ArrayBuffer
            ? Array.from(new Uint8Array(buf))
            : Array.from(buf);
        return this._send('loadFile', { data: bytes, fileName }, 20000);
    }
}

let _rhwpClient = null;
let _rhwpConsentGranted = false;

function confirmRhwpExternalPreview() {
    if (_rhwpConsentGranted) return true;
    const ok = window.confirm(
        '정밀 미리보기는 외부 rhwp WebAssembly 뷰어를 불러오고, 생성된 HWPX 바이트를 그 iframe으로 전달합니다.\n\n'
        + '원본 파일을 서버에 업로드하지는 않지만 외부 뷰어 코드가 문서를 해석합니다. 계속할까요?'
    );
    if (ok) _rhwpConsentGranted = true;
    return ok;
}

function getXmlNodesByName(root, localName) {
    return [
        ...Array.from(root.getElementsByTagNameNS('*', localName)),
        ...Array.from(root.getElementsByTagName(localName)),
        ...Array.from(root.getElementsByTagName(`hp:${localName}`)),
    ].filter((node, index, arr) => arr.indexOf(node) === index);
}

function hwpUnitToMm(value) {
    const n = Number(value);
    return Number.isFinite(n) ? `${(n / 283.465).toFixed(1)}mm` : '-';
}

function buildFallbackParagraphs(sectionXml, previewText) {
    const doc = new DOMParser().parseFromString(sectionXml || '', 'application/xml');
    const parseError = getXmlNodesByName(doc, 'parsererror')[0];
    if (parseError) {
        return {
            margins: null,
            tableCount: 0,
            paragraphs: previewText ? previewText.split(/\r?\n/).filter(Boolean) : [],
        };
    }

    const margins = getXmlNodesByName(doc, 'margin')[0] || null;
    const tableCount = getXmlNodesByName(doc, 'tbl').length;
    const pNodes = getXmlNodesByName(doc, 'p');
    const paragraphs = pNodes.map(p => {
        const text = getXmlNodesByName(p, 't')
            .map(node => node.textContent || '')
            .join('')
            .trim();
        return text;
    }).filter(Boolean);

    if (!paragraphs.length && previewText) {
        paragraphs.push(...previewText.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    }

    return { margins, tableCount, paragraphs };
}

async function renderBuiltInPreview(blob, sourceError, loading, countEl) {
    if (typeof JSZip === 'undefined') throw new Error('JSZip이 로드되지 않았습니다.');

    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const sectionFiles = zip.file(/^Contents\/section\d+\.xml$/).sort((a, b) => parseInt(a.name.replace(/\D/g, ''), 10) - parseInt(b.name.replace(/\D/g, ''), 10));
    if (!sectionFiles.length) throw new Error('Contents/section0.xml을 찾을 수 없습니다.');

    const [sectionXmls, previewText] = await Promise.all([
        Promise.all(sectionFiles.map(file => file.async('string'))),
        zip.file('Preview/PrvText.txt')?.async('string').catch(() => '') || '',
    ]);
    const sections = sectionXmls.map((xml, i) => buildFallbackParagraphs(xml, i ? '' : previewText));
    const { margins } = sections[0];
    const tableCount = sections.reduce((sum, section) => sum + section.tableCount, 0);
    const paragraphs = sections.flatMap(section => section.paragraphs);
    const fileName = (state.file?.name || 'document').replace(/\.[^.]+$/, '') + '.hwpx';
    const shown = paragraphs.slice(0, 120);
    const marginItems = margins ? [
        ['위', 'top'], ['아래', 'bottom'], ['왼쪽', 'left'], ['오른쪽', 'right'],
        ['머리말', 'header'], ['꼬리말', 'footer'],
    ].map(([label, attr]) => `
        <span><strong>${label}</strong>${hwpUnitToMm(margins.getAttribute(attr))}</span>
    `).join('') : '<span>여백 정보를 찾지 못했습니다.</span>';

    loading.classList.add('preview-loading--fallback');
    loading.style.display = 'flex';
    // eslint-disable-next-line no-unsanitized/property -- static template with no user-controlled interpolations
    loading.innerHTML = `
        <div class="fallback-preview">
            <div class="fallback-preview-head">
                <div>
                    <strong>HWPX 텍스트 미리보기</strong>
                    <p>생성된 HWPX 내용을 텍스트로 표시합니다. 정확한 서식은 한컴오피스에서 확인하세요.</p>
                </div>
                ${state.downloadUrl ? `<a class="fallback-download" href="${state.downloadUrl}" download="${escHtml(fileName)}">다운로드</a>` : ''}
            </div>
            <div class="fallback-notice">
                외부 미리보기 뷰어가 응답하지 않아 내장 텍스트 미리보기로 전환되었습니다.
            </div>
            <div class="fallback-meta">
                <span><strong>파일</strong>${escHtml(fileName)}</span>
                <span><strong>표</strong>${tableCount}개</span>
                ${marginItems}
            </div>
            <div class="fallback-doc">
                ${shown.length
                    ? shown.map(text => `<p>${escHtml(text)}</p>`).join('')
                    : '<p class="fallback-empty">표시할 텍스트가 없습니다. 다운로드한 HWPX를 한컴오피스에서 확인해 주세요.</p>'}
            </div>
        </div>`;

    if (countEl) countEl.textContent = `구조 미리보기 · ${paragraphs.length}문단`;
}

/** IR 인라인 런 배열 → HTML (bold/italic/underline/strike/첨자/color/code/footnote) */
function irRunsToHtml(runs) {
    let h = '';
    for (const r of (runs || [])) {
        if (r.footnote) { h += `<sup class="ir-fn" title="${escHtml(r.footnote)}">[주]</sup>`; continue; }
        let t = escHtml(r.text || '');
        if (!t) continue;
        if (r.equation) { h += `<span class="ir-equation" title="한글 수식으로 들어갑니다">${t}</span>`; continue; }
        const script = { super: 'sup', sub: 'sub' }[r.script];
        if (r.code) { t = `<code>${t}</code>`; h += script ? `<${script}>${t}</${script}>` : t; continue; }
        if (r.bold) t = `<strong>${t}</strong>`;
        if (r.italic) t = `<em>${t}</em>`;
        const deco = [];
        if (r.underline) deco.push('underline');
        if (r.strike) deco.push('line-through');
        const css = (r.color && /^#[0-9A-Fa-f]{6}$/.test(r.color) ? `color:${r.color};` : '')
                  + (deco.length ? `text-decoration:${deco.join(' ')};` : '');
        // style= 속성 대신 data 속성 사용 → applyIrStyles()가 DOM API로 적용(CSP unsafe-inline 불필요)
        t = css ? `<span data-ir-run-style="${escHtml(css)}">${t}</span>` : t;
        if (script) t = `<${script}>${t}</${script}>`;
        let href = '';
        try {
            const url = new URL(String(r.href || ''));
            if (['http:', 'https:', 'mailto:'].includes(url.protocol)) href = url.href;
        } catch (_) {}
        h += href ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${t}</a>` : t;
    }
    return h;
}

/** IR list 블록 → HTML (중첩 level 들여쓰기·번호·체크박스) */
function irListToHtml(block) {
    const cell = v => escHtml(typeof v === 'object' ? (v?.text ?? '') : String(v ?? ''));
    let h = '<div class="ir-list">', auto = 0;
    for (const raw of (block.items || [])) {
        const it = typeof raw === 'object' ? raw : { text: raw };
        const level = Math.max(0, Math.min(it.level || 0, 4));
        const ordered = it.ordered != null ? it.ordered : !!block.ordered;
        let marker;
        if (it.task) marker = it.checked ? '☑' : '☐';
        else if (ordered) marker = typeof it.marker === 'string' ? it.marker : `${it.marker != null ? it.marker : (++auto)}.`;
        else marker = it.bullet || '•';
        const content = Array.isArray(it.runs) && it.runs.length ? irRunsToHtml(it.runs) : cell(it);
        h += `<div class="ir-li" data-ir-indent="${level}">${escHtml(marker)} ${content}</div>`;
        for (const cb of (it.codeBlocks || [])) h += `<pre class="ir-code"><code>${escHtml(cb.text || '')}</code></pre>`;
    }
    return h + '</div>';
}

/** IR table 블록 → HTML (머리행·셀 배경색·병합 반영) */
function irTableToHtml(block) {
    // 칸의 글자 서식(runs·color)과 정렬(align)도 한글 결과와 같게 보여 준다.
    const txt = c => {
        if (typeof c !== 'object') return escHtml(String(c ?? ''));
        if (!c?.color && !c?.runs?.length) return escHtml(c?.text ?? '');
        return irRunsToHtml((c.runs?.length ? c.runs : [{ text: c.text ?? '' }]).map(run => (run.color || !c.color ? run : { ...run, color: c.color })));
    };
    const alignAttr = c => (['left', 'center', 'right'].includes(c?.align) ? ` data-ir-align="${c.align}"` : '');
    const bg  = c => (typeof c === 'object' ? (c?.bg || null) : null);
    const cs  = c => (typeof c === 'object' ? (c?.colSpan || 1) : 1);
    const rs  = c => (typeof c === 'object' ? (c?.rowSpan || 1) : 1);
    const rows = (block.header && block.header.length ? [{ cells: block.header, hd: true }] : [])
        .concat((block.rows || []).map(r => ({ cells: r, hd: false })));
    // 실제 HWPX 표와 같은 정렬(머리행 가운데, 숫자 오른쪽, 그 외 왼쪽)을 미리보기에서도 보여준다.
    const rawText = c => (typeof c === 'object' ? (c?.text ?? '') : String(c ?? ''));
    let h = '<table class="ir-table"><tbody>';
    for (const row of rows) {
        h += '<tr>';
        for (const c of (row.cells || [])) {
            if (rs(c) === 0) continue;   // 세로병합 연속 sentinel
            const tag = row.hd ? 'th' : 'td';
            const span = `${cs(c) > 1 ? ` colspan="${cs(c)}"` : ''}${rs(c) > 1 ? ` rowspan="${rs(c)}"` : ''}`;
            const numClass = (!row.hd && isNumericCell(rawText(c))) ? ' class="ir-cell-num"' : '';
            const b = bg(c);
            // bg는 "#RRGGBB" または "#RGB" 형식만 허용 — data 속성으로 전달해 applyIrStyles()가 DOM API 적용
            const validBg = b && /^[0-9A-Fa-f]{3}([0-9A-Fa-f]{3})?$/.test(String(b)) ? String(b) : null;
            const bgAttr = validBg ? ` data-ir-bg="${validBg}"` : '';
            h += `<${tag}${span}${numClass}${bgAttr}${alignAttr(c)}>${txt(c)}</${tag}>`;
        }
        h += '</tr>';
    }
    return h + '</tbody></table>';
}

/**
 * innerHTML 삽입 후 data-ir-* 속성을 DOM API로 스타일에 반영한다.
 * style= 속성 대신 DOM API를 사용하므로 CSP style-src 'unsafe-inline' 불필요.
 */
function applyIrStyles(root) {
    if (!root) return;
    root.querySelectorAll('[data-ir-run-style]').forEach(el => {
        el.style.cssText = el.getAttribute('data-ir-run-style');
        el.removeAttribute('data-ir-run-style');
    });
    root.querySelectorAll('[data-ir-indent]').forEach(el => {
        const level = Math.max(0, Math.min(4, parseInt(el.dataset.irIndent, 10) || 0));
        el.style.paddingLeft = `${level * 1.4 + 1}em`;
        el.removeAttribute('data-ir-indent');
    });
    root.querySelectorAll('[data-ir-bg]').forEach(el => {
        el.style.backgroundColor = `#${el.dataset.irBg}`;
        el.removeAttribute('data-ir-bg');
    });
    root.querySelectorAll('[data-ir-align]').forEach(el => {
        el.style.textAlign = el.dataset.irAlign;
        el.removeAttribute('data-ir-align');
    });
    root.querySelectorAll('[data-ir-width]').forEach(el => {
        const w = Math.max(0, Math.min(100, Number(el.dataset.irWidth) || 0));
        el.style.width = `${w}%`;
        el.removeAttribute('data-ir-width');
    });
    root.querySelectorAll('[data-font-family]').forEach(el => {
        el.style.fontFamily = `'${el.dataset.fontFamily}', var(--font-main)`;
        el.removeAttribute('data-font-family');
    });
}

/** 제목은 글만 보여 준다. 첨자가 있을 때만 그 자리를 살린다. */
function irHeadingToHtml(text, runs) {
    return runs?.some(run => run.script)
        ? irRunsToHtml(runs.map(run => ({ text: run.text, script: run.script }))) : escHtml(text || '');
}

/** IR blocks → HTML (재귀: 인용 중첩 지원) */
function irBlocksToHtml(blocks) {
    let h = '';
    for (const b of (blocks || [])) {
        if (b.breakBefore === 'page' || (b.type === 'section' && !b.continuous)) h += '<div class="ir-page-break"></div>';
        switch (b.type) {
            case 'heading': { const l = Math.min(b.level || 1, 6); h += `<h${l}>${irHeadingToHtml(b.text, b.runs)}</h${l}>`; break; }
            case 'para':
                if (b.runs && b.runs.length) { const inner = irRunsToHtml(b.runs); h += `<p>${inner || '&nbsp;'}</p>`; }
                else if (b.text && b.text.trim()) h += `<p>${escHtml(b.text)}</p>`;
                else h += '<p>&nbsp;</p>';
                break;
            case 'blank': h += '<p>&nbsp;</p>'; break;
            case 'hr':    h += '<hr>'; break;
            case 'code':  h += `<pre class="ir-code"><code>${escHtml(b.text || '')}</code></pre>`; break;
            case 'list':  h += irListToHtml(b); break;
            case 'table': h += irTableToHtml(b); break;
            case 'quote': h += `<blockquote>${irBlocksToHtml(b.blocks)}</blockquote>`; break;
            case 'image-source':   // 직접 입력 미리보기는 그림을 불러오기 전이다
            case 'image': {
                // 브라우저는 EMF·WMF를 그리지 못한다. 설명이 없으면 파일 이름이라도 보여 준다.
                const name = b.alt || (/\.(emf|wmf)$/i.test(b.binName || '') ? b.binName : '');
                h += `<p class="ir-image">🖼 [이미지${name ? ': ' + escHtml(name) : ''}]</p>`; break;
            }
            case 'chart': h += '<p class="ir-image">📊 [차트: 한글에서 열면 그려집니다]</p>'; break;
            default: if (b.text) h += `<p>${escHtml(b.text)}</p>`;
        }
    }
    return h;
}

const PREVIEW_PAPER_MM = {
    A3:     { width: 297, height: 420 },
    A4:     { width: 210, height: 297 },
    B5:     { width: 182, height: 257 },
    Letter: { width: 215.9, height: 279.4 },
};

function applyPreviewPaper(pageEl) {
    if (!pageEl) return;
    const base = PREVIEW_PAPER_MM[state.paperSize] || PREVIEW_PAPER_MM.A4;
    const landscape = state.orientation === 'landscape';
    const widthMm = landscape ? base.height : base.width;
    const heightMm = landscape ? base.width : base.height;
    const widthPx = Math.round(720 * (widthMm / PREVIEW_PAPER_MM.A4.width));

    pageEl.style.setProperty('--preview-page-width', `${widthPx}px`);
    pageEl.style.setProperty('--preview-page-ratio', `${widthMm} / ${heightMm}`);
    pageEl.dataset.paper = state.paperSize || 'A4';
    pageEl.dataset.orientation = landscape ? 'landscape' : 'portrait';
}

/**
 * 여러 쪽에 걸칠 수 있는 블록을 [빈 껍데기 만들기, 조각들]로 나눈다. 못 나누면 null.
 * 한글도 표를 행 단위로 넘기므로 같은 단위로 나눈다. 세로 병합된 행은 한 조각으로 묶는다.
 */
function previewPieces(node) {
    if (node.matches('table')) {
        const rows = Array.from(node.rows);
        const headerRow = rows[0]?.querySelector('th') ? rows.shift() : null;
        const pieces = [];
        for (let i = 0; i < rows.length;) {
            let end = i + 1;
            for (let r = i; r < end; r++) {
                for (const cell of rows[r].cells) end = Math.min(rows.length, Math.max(end, r + cell.rowSpan));
            }
            pieces.push(rows.slice(i, end));
            i = end;
        }
        return {
            pieces,
            shell: () => {
                const table = node.cloneNode(false);
                const body = document.createElement('tbody');
                if (headerRow) body.append(headerRow.cloneNode(true));
                table.append(body);
                return { root: table, add: piece => body.append(...piece), remove: piece => piece.forEach(row => row.remove()) };
            },
        };
    }
    if (node.matches('pre')) {
        const lines = node.textContent.split('\n');
        return {
            pieces: lines,
            shell: () => {
                const pre = node.cloneNode(false);
                const code = document.createElement('code');
                pre.append(code);
                const own = [];
                const draw = () => { code.textContent = own.join('\n'); };
                return { root: pre, add: line => { own.push(line); draw(); }, remove: () => { own.pop(); draw(); } };
            },
        };
    }
    if (node.matches('.ir-list, blockquote')) {
        return {
            pieces: Array.from(node.children),
            shell: () => {
                const root = node.cloneNode(false);
                return { root, add: piece => root.append(piece), remove: piece => piece.remove() };
            },
        };
    }
    return null;
}

/** 화면이 종이보다 좁으면 종이째 줄인다. 쪽 나눔은 항상 같은 폭에서 하므로 쪽수는 기기와 무관하다. */
function fitPreviewZoom(irBox) {
    const page = irBox?.querySelector('.ir-page');
    if (!page) return;
    const style = getComputedStyle(irBox);
    const available = irBox.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const natural = parseFloat(page.style.getPropertyValue('--preview-page-width')) || 720;
    const scale = Math.min(1, Math.max(0.2, available / natural));
    // zoom은 글자를 다시 배치해 쪽이 넘칠 수 있다. 배치는 그대로 두고 그림처럼 줄인 뒤 남는 자리만 당긴다.
    const pages = Array.from(irBox.querySelectorAll('.ir-page'));
    const heights = pages.map(node => node.offsetHeight);
    pages.forEach((node, index) => {
        node.style.transform = scale < 1 ? `scale(${scale})` : '';
        node.style.margin = scale < 1
            ? `0 ${(scale - 1) * natural}px ${(scale - 1) * heights[index] + 24}px 0` : '';
    });
}

function paginatePreview(irBox) {
    const firstPage = irBox?.querySelector('.ir-page');
    if (!firstPage) return 0;

    const content = Array.from(firstPage.children);
    firstPage.replaceChildren();
    const pages = [firstPage];

    const sizePage = page => {
        applyPreviewPaper(page);
        const base = PREVIEW_PAPER_MM[state.paperSize] || PREVIEW_PAPER_MM.A4;
        const widthMm = state.orientation === 'landscape' ? base.height : base.width;
        const heightMm = state.orientation === 'landscape' ? base.width : base.height;
        page.style.height = `${Math.round(parseFloat(page.style.getPropertyValue('--preview-page-width')) * heightMm / widthMm)}px`;
    };
    sizePage(firstPage);

    const current = () => pages[pages.length - 1];
    const overflows = () => current().scrollHeight > current().clientHeight + 1;
    const addPage = () => {
        const page = document.createElement('div');
        page.className = 'ir-page';
        irBox.appendChild(page);
        pages.push(page);
        sizePage(page);
    };
    // 한 쪽보다 큰 한 덩어리(아주 긴 칸 등)는 자르지 않고 종이를 늘려 전부 보여 준다.
    const growPage = () => { current().style.height = 'auto'; current().style.aspectRatio = 'auto'; };

    for (const node of content) {
        if (node.classList.contains('ir-page-break')) {
            if (current().children.length) addPage();
            continue;
        }
        current().appendChild(node);
        if (!overflows()) continue;
        node.remove();

        const split = previewPieces(node);
        if (!split || split.pieces.length < 2) {
            if (current().children.length) addPage();
            current().appendChild(node);
            if (overflows()) growPage();
            continue;
        }
        let shell = split.shell();
        let filled = 0;
        current().appendChild(shell.root);
        for (const piece of split.pieces) {
            shell.add(piece);
            if (!overflows()) { filled++; continue; }
            if (filled || current().children.length > 1) {
                shell.remove(piece);
                if (!filled) shell.root.remove();
                addPage();
                shell = split.shell();
                current().appendChild(shell.root);
                shell.add(piece);
            }
            filled = 1;
            if (overflows()) growPage();
        }
    }

    fitPreviewZoom(irBox);
    return pages.length;
}

/** 미리보기 모달 열기 — 기본은 IR을 HTML로 즉시 렌더(빠르고 100% 로컬) */
function openPreview(blob) {
    const modal = document.getElementById('preview-modal');
    if (!modal) return;
    openModal(modal);

    const irBox   = document.getElementById('preview-ir');
    const wrap    = document.getElementById('preview-iframe-wrap');
    const countEl = document.getElementById('preview-pagecount');
    if (countEl) countEl.textContent = '';
    if (wrap) wrap.hidden = true;          // 정밀(rhwp) 영역은 기본 숨김
    const precise = document.getElementById('open-rhwp-precise');
    if (precise) precise.hidden = !blob;   // 변환 전에는 정밀 뷰어에 넘길 HWPX가 없다
    if (irBox) {
        irBox.hidden = false;
        // eslint-disable-next-line no-unsanitized/property -- escHtml(state.ir.title) and irBlocksToHtml() apply escHtml() to all user content
        irBox.innerHTML = state.ir
            ? `<div class="ir-page">${state.ir.title && state.ir.title.trim()
                ? `<h1 class="ir-title">${irHeadingToHtml(state.ir.title.trim(), titleScriptRuns(state.ir))}</h1>` : ''}${irBlocksToHtml(state.ir.blocks)}</div>`
            : '<p class="preview-empty">미리보기할 내용이 없습니다. 먼저 파일을 변환해 주세요.</p>';
        applyIrStyles(irBox);
        const pageCount = paginatePreview(irBox);
        if (countEl && pageCount > 1) {
            countEl.textContent = `${state.paperSize || 'A4'} · ${state.orientation === 'landscape' ? '가로' : '세로'} · ${pageCount}쪽`;
        }
    }
    if (countEl && !countEl.textContent) {
        countEl.textContent = `${state.paperSize || 'A4'} · ${state.orientation === 'landscape' ? '가로' : '세로'}`;
    }
}

window.addEventListener('resize', () => fitPreviewZoom(document.getElementById('preview-ir')));

/** 변환하지 않고 현재 설정으로 읽은 내용을 미리 본다(단일 파일). */
async function previewBeforeConvert(button) {
    const item = state.queue[0];
    if (!item || state.isConverting) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '파일을 읽는 중…';
    try {
        state.ir = await getPreparedIrForFile(item.file);
        openPreview(null);
    } catch (error) {
        const failure = classifyConversionError(error, item.ext);
        showToast(`<strong>미리보기를 만들 수 없습니다</strong> <span>${escHtml(failure.action)}</span>`, { timeout: 6000 });
    } finally {
        button.disabled = false;
        button.textContent = label;
    }
}

/** 정밀 미리보기 — 외부 rhwp(WebAssembly) 뷰어를 선택적으로 로드 */
async function loadRhwpPrecise() {
    const wrap    = document.getElementById('preview-iframe-wrap');
    const irBox   = document.getElementById('preview-ir');
    const iframe  = document.getElementById('rhwp-iframe');
    const loading = document.getElementById('preview-loading');
    const countEl = document.getElementById('preview-pagecount');
    if (!wrap || !iframe || !state.hwpxBlob) return;
    if (!confirmRhwpExternalPreview()) return;

    if (irBox) irBox.hidden = true;
    wrap.hidden = false;
    if (!iframe.src && iframe.dataset.src) iframe.src = iframe.dataset.src;  // 클릭 시에만 외부 로드

    loading.classList.remove('preview-loading--fallback');
    loading.style.display = 'flex';
    loading.innerHTML = `
        <div class="preview-loading-center">
            <div class="loading-spinner"></div>
            <p>rhwp 뷰어를 불러오는 중...</p>
            <p class="preview-loading-sub">최초 실행 시 WebAssembly 로드로 10~20초 소요될 수 있습니다</p>
        </div>`;

    try {
        if (!_rhwpClient) _rhwpClient = new RhwpEditorClient(iframe);
        await _rhwpClient.waitReady();
        const buf      = await state.hwpxBlob.arrayBuffer();
        // 외부 뷰어에는 문서 바이트만 넘긴다. 원본 파일명은 개인정보일 수 있어 고정 이름을 쓴다.
        const result   = await _rhwpClient.loadFile(buf, 'document.hwpx');
        if (result?.pageCount && countEl) countEl.textContent = `총 ${result.pageCount}페이지`;
        loading.style.display = 'none';
    } catch (err) {
        console.error('[rhwp]', err);
        loading.innerHTML = `
            <div class="preview-loading-center rhwp-error">
                <p class="rhwp-error-icon">⚠</p>
                <p class="rhwp-error-title">정밀 미리보기를 불러오지 못했습니다</p>
                <p class="rhwp-error-detail">${escHtml(err.message || '')}</p>
                <p class="rhwp-error-hint">
                    기본 미리보기를 사용하거나, 다운로드 후 한컴오피스에서 확인하세요.
                </p>
            </div>`;
    }
}


// ─────────────────────────────────────────────────────────────────────────
// [업데이트 내역]
//   changelog.json 로드 후 버전별 사용자/개발자 변경사항 렌더링
// ─────────────────────────────────────────────────────────────────────────
let _changelogData = null;
let _changelogTab  = 'user';

/** 업데이트 내역 모달 열기 */
async function showChangelog() {
    const modal = document.getElementById('changelog-modal');
    if (!modal) return;

    openModal(modal);

    if (!_changelogData) {
        try {
            const res = await fetch('changelog.json');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            _changelogData = await res.json();
        } catch (e) {
            document.getElementById('changelog-content').innerHTML =
                '<p class="changelog-load-error">업데이트 내역을 불러오지 못했습니다.</p>';
            return;
        }
    }
    renderChangelogContent(_changelogTab);
}

/** 선택된 탭(user|dev|admin|quality)에 맞게 changelog-content 렌더링 */
function renderChangelogContent(tab) {
    _changelogTab = tab;
    const el = document.getElementById('changelog-content');
    if (!el || !_changelogData) return;

    if (tab === 'admin') {
        // eslint-disable-next-line no-unsanitized/property -- renderAdminPanel() returns static HTML with escHtml() for all dynamic values
        el.innerHTML = renderAdminPanel();
        bindLabControl();
        return;
    }
    if (tab === 'quality') {
        // eslint-disable-next-line no-unsanitized/property -- renderQualityPanel() returns static HTML with escHtml() for all dynamic values
        el.innerHTML = renderQualityPanel();
        applyIrStyles(el);
        return;
    }
    if (tab === 'roadmap') {
        // 계획 데이터는 roadmap.json에서 온다. 화면에 내용을 적어두면
        // 데이터와 갈라져 잘못된 판단의 근거가 된다.
        el.textContent = '고도화 계획을 불러오는 중...';
        (async () => {
            try {
                const mod = await import('./roadmap-panel.js');
                const data = await mod.loadRoadmap();
                if (_changelogTab !== 'roadmap') return;   // 그 사이 탭이 바뀜
                // eslint-disable-next-line no-unsanitized/property -- renderRoadmapPanel escapes every dynamic value via the escHtml passed in
                el.innerHTML = mod.renderRoadmapPanel(data, escHtml);
            } catch (err) {
                console.error('[고도화 계획]', err);
                el.textContent = '고도화 계획을 불러오지 못했습니다.';
            }
        })();
        return;
    }

    const groups = [];
    for (const version of _changelogData.versions || []) {
        const date = version.date || '날짜 없음';
        let group = groups.find(item => item.date === date);
        if (!group) {
            group = { date, versions: [] };
            groups.push(group);
        }
        group.versions.push(version);
    }

    // eslint-disable-next-line no-unsanitized/property -- escHtml(group.date) applied; sub-renderers use escHtml() for changelog text
    el.innerHTML = groups.map(group => `
        <section class="changelog-date-group">
            <div class="changelog-date-heading">${escHtml(group.date)}</div>
            ${tab === 'user' ? renderMergedUserChangelog(group.versions) : renderVersionedChangelog(group.versions, tab)}
        </section>
    `).join('');
}

function versionLabel(version) {
    return version.range ? version.range : `v${version.version}`;
}

function renderMergedUserChangelog(versions) {
    const labels = versions.map(versionLabel);
    const mergedItems = [];
    const seen = new Set();
    for (const version of versions) {
        for (const item of version.user || []) {
            if (seen.has(item)) continue;
            seen.add(item);
            mergedItems.push(item);
        }
    }
    const badge = labels.length > 1 ? `${labels[labels.length - 1]} – ${labels[0]}` : labels[0];
    return `
        <div class="changelog-version">
            <div class="changelog-version-header">
                <span class="changelog-ver-badge">${escHtml(badge)}</span>
            </div>
            <ul class="changelog-list">
                ${mergedItems.map(item => `<li>${escHtml(item)}</li>`).join('')}
            </ul>
        </div>
    `;
}

function renderVersionedChangelog(versions, tab) {
    return versions.map(v => `
        <div class="changelog-version">
            <div class="changelog-version-header">
                <span class="changelog-ver-badge">${escHtml(versionLabel(v))}</span>
            </div>
            <ul class="changelog-list">
                ${(v[tab] || []).map(item => `<li>${escHtml(item)}</li>`).join('')}
            </ul>
        </div>
    `).join('');
}

// golden test에서 page.evaluate()로 호출하는 app.js 내부 함수/상수 노출
if (typeof window !== 'undefined') {
    window.applyPreviewPaper = applyPreviewPaper;
    window.applyDocumentTitlePolicy = applyDocumentTitlePolicy;
    window.resolveOutputFontName = resolveOutputFontName;
    window.FONT_DOWNLOADS = FONT_DOWNLOADS;

    // 폴더 드롭 검사용. 브라우저 자동화로는 DataTransfer에 실제 디렉터리
    // 엔트리를 넣을 수 없어, 드롭 처리 진입점을 직접 호출해 검증한다.
    window.__tohwpxTest = {
        handleDropTransfer,
        queueLength: () => state.queue.length,
    };
}

// [B1] 모든 const/let 선언 이후에 실행 — 모듈 TDZ(FORMAT_INFO 등) 회피
// 클래식 스크립트는 DOMContentLoaded 이후 실행됐으나, 모듈은 선언 전 호출 시 TDZ 오류
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initApp);
} else {
    initApp();
}

// 서비스워커 등록 — 캐시‑퍼스트 오프라인 지원 및 재방문 속도 개선
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
