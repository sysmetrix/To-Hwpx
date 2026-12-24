# To HWPX

AX Challenger 2026 프로젝트로 제작된 브라우저에서 바로 실행되는 문서 변환기입니다. Markdown, DOCX, HTML 등 다양한 포맷을 한글 오피스(.hwpx) 파일로 변환합니다.

**정식 운영 주소:** https://to-hwpx.vercel.app/

**재해복구 미러:** https://sysmetrix.github.io/To-Hwpx/

**직전 화면(v4.22.6):** https://sysmetrix.github.io/To-Hwpx/legacy/v4.22.6/

---

## 주요 특징

- **로컬 변환** — 원본 파일과 변환된 HWPX는 서버에 업로드되지 않습니다. 단, Markdown·HTML의 원격 이미지는 해당 이미지 서버에 브라우저가 직접 요청하고, 정밀 미리보기(베타)를 누르면 외부 rhwp iframe에 생성된 HWPX 바이트를 전달합니다. HWP5 엔진은 같은 서비스 도메인에 고정 배포합니다.
- **설치 불필요** — 한컴 오피스 없이도 .hwpx 파일을 생성합니다.
- **PC·모바일 지원** — 데스크톱과 모바일 브라우저에서 같은 변환 흐름으로 동작합니다.
- **드래그앤드롭** — 파일을 끌어다 놓거나 클릭해서 선택합니다.
- **직접 입력** — 파일 없이 MD·HTML·TXT·CSV/TSV·JSON 텍스트를 바로 붙여넣어 변환합니다. 형식 추천·오류 진단·미리보기와 HTML 복사·다운로드도 지원합니다.
- **PWA 지원** — 오프라인에서도 동작합니다 (서비스 워커 캐싱). PDF·HWP 엔진은 처음 쓸 때 한 번 내려받은 뒤부터 오프라인에서 쓸 수 있습니다.
- **다양한 옵션** — 한글 폰트, 글꼴 크기, 용지 크기, 여백 등을 자유롭게 설정합니다.
- **작업 공간** — 준비 → 설정 → 결과 흐름, 예제 문서, 성공·경고·실패 요약을 한 화면에서 제공합니다.
- **로컬 최근 작업·프리셋** — 파일 메타데이터와 설정만 IndexedDB에 저장합니다. 문서 본문·IR·파일 바이트·Blob·원격 URL은 저장하지 않으며 기록을 끄거나 삭제할 수 있습니다.
- **상용 직접 입력 작업 공간** — MD·HTML·TXT·CSV/TSV·JSON 형식 자동 추천, 줄 번호·찾기/바꾸기, 문법 오류 위치, 대용량 수동 미리보기와 선택형 로컬 초안 복구를 제공합니다. 초안 복구는 기본적으로 꺼져 있고 원문은 서버로 전송하지 않습니다.

---

## 지원 포맷

### 기본 서비스 (즉시 사용 가능)

| 포맷 | 품질 | 특징 |
|------|------|------|
| **MD** (Markdown) | ★★★ | 제목·표·코드블록·목록·클릭 가능한 본문 링크·삽입 가능한 이미지·`<sup>`/`<sub>` 첨자 지원. 상대경로·접근 차단 이미지는 대체 문구 처리. |
| **HTML** | ★★☆ | h1~h6, table, ul/ol 등 주요 태그와 본문·표 칸의 그림, 그림 설명, 위아래 첨자 지원. 상대경로·접근 차단 그림은 대체 문구 처리(명령줄은 문서 폴더 안의 그림을 읽음). CSS 레이아웃·SVG는 옮기지 않음. |
| **DOCX** (Word) | ★★★ | 본문·제목 후보·목록·하이퍼링크·표·이미지(EMF·WMF 포함)·각주·미주·주석(각주 형태)과 주요 인라인 서식(위아래 첨자 포함), 구역별 용지·다단·머리글·쪽 번호, 쪽 나눔, 수식, 글상자의 글 지원. 첫 쪽·짝수 쪽이 다른 머리글은 글과 쪽 번호를 옮김. 머리글의 정렬·그림, 글상자의 위치·테두리는 옮기지 않고, 차트는 편집할 수 있는 한글 차트와 값 표로, 스마트아트는 글 목록으로 옮김. |
| **HWP** (한글) | ★★☆ | 표(병합·테두리·바탕색), 그림, 자동 번호, 들여쓰기, 글꼴·장평·자간, 목차 점선, 머리말, 각주, 구역·다단까지 옮깁니다. 글상자는 글만 옮깁니다. HWPX는 출력 형식이며, 업로드하면 같은 방법으로 읽습니다. 웹앱에서만 지원합니다. |
| **TXT** | ★★★ | 빈 줄 기반 문단 구분. EUC-KR 자동 감지. |
| **CSV / XLSX** | ★★☆ | CSV 전체 또는 XLSX의 보이는 시트를 모두 표로 변환하고 칸 병합·바탕색·열 너비 비율을 유지. XLSX는 글자 색·굵게·기울임·밑줄·취소선·위아래 첨자·가로 맞춤·링크도 유지하고, 차트는 한글 차트로, 그림은 그림으로 옮겨 표 아래에 둠(구형 XLS는 표만). XLSX는 안전한 작업자에서 최대 20MB·20,000행·256열까지 처리하며 글꼴·글자 크기·테두리는 손실. |
| **JSON** | ★★☆ | 객체·배열 값을 문단·목록·표로 펼침. 보고서형 레이아웃 자동 설계는 하지 않음. |

### 확장 서비스

| 포맷 | 품질 | 상태 |
|------|------|------|
| **IPYNB** (Jupyter Notebook) | ★★☆ | 지원됨. 마크다운·코드·출력 셀(이미지 포함) 변환. |
| **PPTX** (PowerPoint) | ★☆☆ | 지원됨(베타). 슬라이드 순서대로 제목·본문·목록·표·그림(EMF·WMF 포함)·발표자 노트 추출. 굵게·글자색·링크와 표 칸 색을 유지하고, 흰 종이에서 읽기 어려운 밝은 글자색은 검은 글자로 바꿈. 차트는 편집할 수 있는 한글 차트와 값 표로, 스마트아트는 글 목록으로 옮김. 레이아웃·애니메이션·도형 위치는 손실. |
| **PDF** | ★★☆ | 글자·제목·표·목록·그림을 좌표에서 추론. 스캔본은 고를 때만 브라우저 안에서 글자를 인식하며 틀린 글자가 있을 수 있음. |
| **ODT / RTF** | ★★☆ | 개발 예정. |
| **EPUB** | ★★☆ | 개발 예정. |

---

## 사용 방법

1. **파일 선택** — 드롭존에 파일을 드래그하거나 클릭하여 선택합니다.
2. **옵션 설정** — 한글 폰트, 글꼴 크기, 용지 크기, 여백을 필요에 맞게 변경합니다.
3. **변환** — `변환하기` 버튼을 클릭하면 7단계 파이프라인이 실행됩니다.
4. **다운로드** — 변환 완료 후 자동 다운로드되거나, 완료 카드에서 다시 받을 수 있습니다.

> **HWP 파일을 더 잘 변환하려면:** 한글 프로그램에서 `파일 → 다른 이름으로 저장` 후 파일 형식을 **HWPX(\*.hwpx)** 로 변경하여 저장한 뒤 업로드하면 훨씬 높은 품질로 변환됩니다.

## 명령줄과 AI 에이전트 (tohwpx CLI · MCP)

웹앱과 **같은 렌더러**를 Node에서도 쓸 수 있습니다. 두 경로가 같은 HWPX를 만드는지는 `npm run test:core`가 엔트리 단위로 검사합니다.

### CLI

```bash
node js/core/cli.js README.md                 # README.hwpx 생성
node js/core/cli.js notes.md -o 보고서.hwpx --font 함초롬바탕
node js/core/cli.js data/*.csv --out-dir build --paper A3 --orientation landscape
node js/core/cli.js 보고.md --template 기관양식.hwpx --check   # 양식의 글꼴·여백 사용, 읽기 쉬운 문서 점검
node js/core/cli.js 신청서.hwpx --fields                        # 양식의 누름틀 이름 보기
node js/core/cli.js 신청서.hwpx --fill 값.json -o 작성본.hwpx   # 누름틀 채우기 (웹앱 첫 화면의 '양식 채우기'와 같음)
node js/core/cli.js 수료증.hwpx --roster 명단.xlsx --out-dir 수료증   # 명단 한 줄에 한 장. -o 수료증_전체.hwpx면 한 문서로
node js/core/cli.js --help
```

지원 입력은 `.md` `.txt` `.csv` `.tsv` `.json` `.html` `.ipynb` `.docx` `.pptx` `.xlsx` `.xls` `.pdf`입니다. 웹앱과 같은 파서로 읽으며, 같은 결과인지는 `npm run test:input-parity`가 검사합니다. `.docx`는 원본의 용지·여백·글자 크기를 따르고 `--paper`·`--size`·`--template`을 주면 그 값을 씁니다. 구형 `.hwp`는 웹앱에서만 읽습니다.

이미 있는 결과 파일은 덮어쓰지 않습니다. 바꾸려면 `--force`를 붙이세요. Markdown·HTML의 상대 경로 그림은 문서와 같은 폴더(하위 폴더 포함)에서만 읽고, 인터넷 그림은 내려받지 않습니다. 넣지 못한 그림은 표준 오류로 알립니다. `--verify`는 `.hwpx`의 구조만 검사합니다.

`npm install` 없이 저장소만 있으면 돌아갑니다(Node 20 이상).

종료 코드: `0` 성공 / `1` 변환 실패·구조 경고 / `2` 사용법 오류.

### 역방향 — HWPX에서 뽑아내기

```bash
node js/core/cli.js 공문.hwpx --to md      # 공문.md
node js/core/cli.js 공문.hwpx --to html    # 공문.html
```

표는 Markdown 표로, 링크는 Markdown 링크로, 목록은 중첩·순서·체크 상태까지 유지합니다. 한글에서 저장한 문서도 읽지만, 자동 번호의 글자와 글상자·도형의 배치는 빠질 수 있어 결과에 함께 알립니다.

**레이아웃 복제가 아니라 구조 추출입니다.** 서식·여백·글꼴은 포함되지 않고, 그림은 파일 이름만 참조합니다(바이트는 내보내지 않음). 결과에 그 사실을 함께 표시합니다.

### 신구조문대비표

웹앱 첫 화면의 `신구조문대비표`에서 두 문서를 넣으면 바로 만들 수 있습니다. 명령줄에서는 아래처럼 씁니다.

```bash
node js/core/cli.js 개정안.txt --diff 현행.txt -o 신구조문대비표.hwpx
node js/core/cli.js 개정안.txt --diff 현행.txt --changed-only
```

현행 순서를 기준으로 정렬하고, 새 항목은 현행 칸에 `<신설>`, 없앤 항목은 개정안 칸에 `<삭제>`로 표시합니다. 고친 낱말에는 밑줄을 긋습니다. DOCX·PDF 등 다른 입력 파일도 비교할 수 있습니다.

`제N조`가 있으면 조·항·호·목 단위로, 없으면 문단 단위로 비교합니다. 번호와 내용을 함께 보므로 중간에 호가 들어가 뒤의 번호가 밀려도 같은 호끼리 놓입니다. 짝이 애매한 곳은 틀릴 수 있으니 확인하고 쓰세요.

### MCP 서버

AI 에이전트가 한/글 설치 없이 HWPX를 만들 수 있습니다.

```json
{
  "mcpServers": {
    "tohwpx": { "command": "node", "args": ["<저장소 경로>/js/core/mcp-server.js"] }
  }
}
```

| 도구 | 하는 일 |
|---|---|
| `markdown_to_hwpx` | Markdown → HWPX |
| `text_to_hwpx` | TXT·CSV/TSV·JSON → HWPX |
| `ir_to_hwpx` | 공통 IR(JSON)을 직접 렌더 — 정밀 제어용 |
| `file_to_hwpx` | DOCX·XLSX·PPTX·HTML·IPYNB·MD·TXT·CSV·JSON 파일 → HWPX |
| `pdf_to_hwpx` | PDF → HWPX. 구조를 좌표에서 추론하며 근거를 함께 반환 |
| `make_comparison_table` | 현행·개정안(본문 또는 파일) → 신구조문대비표 HWPX. 조·항·호 단위 |
| `draft_official_document` | 공문 초안 골격(두문·본문·결문) HWPX. 공식 별지 서식의 복제는 아님 |
| `list_form_fields` | 양식의 누름틀 이름·안내문·현재 값을 보여 줌 |
| `fill_form` | 누름틀에 글을 넣어 새 HWPX로 저장. 나머지 내용은 그대로 |
| `fill_form_from_roster` | 엑셀·CSV 명단 한 줄에 양식 한 장씩 채움. 한 문서 또는 장마다 파일 |
| `read_hwpx` | HWPX를 읽어 Markdown·HTML·IR로 반환 — 읽고 고쳐 다시 쓰기의 첫 단계 |
| `get_ir_schema` | IR 스키마와 블록별 예시 반환 |

MCP 규격 2026-07-28과 그 이전 규격(2024-11-05~2025-11-25)을 함께 지원합니다. 파일을 만드는 도구는 `overwrite: true`일 때만 기존 파일을 바꾸고, 빠진 내용은 `notices`로 돌려줍니다.

### 스킬과 플러그인

`hwpx-public-doc/`은 Claude 같은 에이전트에 넣는 스킬이며, 웹앱과 같은 엔진을 부릅니다. 배포 파일은 이렇게 만듭니다.

```bash
npm run build:plugin
# dist/tohwpx/              Claude Code 플러그인(스킬 + MCP 서버)
# dist/hwpx-public-doc.zip  스킬만 올릴 때
# dist/npm/                 npm 패키지 tohwpx(명령줄 + MCP + 라이브러리)
claude --plugin-dir dist/tohwpx   # 설치하지 않고 써 보기
```

게시는 저장소 주인이 직접 합니다. `npm run test:agents`가 npm 패키지를 빈 폴더에 설치해 명령·MCP·라이브러리를 모두 돌려 봅니다.

```bash
npm login
npm run test:agents && npm run build:plugin
cd dist/npm && npm publish --dry-run   # 올라갈 내용을 먼저 확인
npm publish                            # 한 번 올린 버전 번호는 다시 쓸 수 없음
```

플러그인은 `dist/.claude-plugin/`과 `dist/tohwpx/`를 공개 저장소에 올리면 `/plugin install tohwpx --marketplace <소유자>/<저장소>`로 설치됩니다. 올리기 전에는 `claude plugin validate dist`로 확인합니다.

범위를 좁게 유지합니다. 읽기·편집 도구를 늘리는 대신 **생성 품질**만 보증합니다.

- 표를 텍스트 행으로 평탄화하지 않습니다(셀 병합·머리행 유지).
- 링크를 표시 문자열로 죽이지 않습니다(`hp:fieldBegin` 하이퍼링크).
- 그림을 `BinData`·manifest·`content.hpf`까지 연결해 넣습니다.
- **구조 검증에 실패한 산출물은 파일로 쓰지 않습니다.** 에이전트가 성공으로 읽고 넘어가면 깨진 문서가 사람 손에 들어가기 때문입니다.

구조 검증 통과가 한컴에서 보이는 것까지 보증하지는 않습니다. 최종 확인은 한컴오피스에서 하세요.

## 개인정보와 외부 요청

원본 파일과 생성된 HWPX는 서버에 업로드하지 않습니다. 브라우저가 외부로 접속하는 경우는 다음으로 제한됩니다.

- 핵심 라이브러리(JSZip, marked, SheetJS)와 기본 웹폰트는 저장소에 고정해 같은 서비스 도메인에서 제공합니다.
- 사용자가 익명 통계에 동의한 경우에만 PostHog 페이지뷰·사용 이벤트
- Markdown·HTML에 원격 이미지가 있는 경우 해당 이미지 URL 직접 요청
- HWP5 입력 처리 시 같은 서비스 도메인의 고정 `@rhwp/core` WASM 로드
- 사용자가 정밀 미리보기(베타)를 확인한 경우 외부 rhwp iframe 로드와 생성 HWPX 바이트 전달

분석 도구에는 문서 본문, 파일명, 문서 제목, 변환된 HWPX 바이트를 보내지 않습니다. 서비스 페이지 주소는 쿼리와 해시를 뗀 경로만 보냅니다. 통계 수집을 거부해도 변환 기능을 사용할 수 있고 지원 환경의 로컬 처리 탭에서 언제든지 변경할 수 있습니다.

정식 운영 정책은 [개인정보처리방침](./privacy.html), [이용약관](./terms.html), [오픈소스·글꼴 고지](./notices.html)를 확인하세요.

---

## 연계 서비스

| 서비스 | 설명 |
|--------|------|
| [MD→HWPX 직접 입력](https://md-to-hwpx.vercel.app/) | Markdown 텍스트를 직접 입력해서 HWPX로 변환 |
| [MD→HTML 변환기](https://md-to-html-seven.vercel.app/) | Markdown을 HTML로 변환 |

---

## 업데이트 내역

최신 변경 사항은 [changelog.json](./changelog.json)에서 확인할 수 있습니다. 페이지 상단의 **📋 vX.Y.Z** 버전 버튼은 관리자 모드(`?admin=1`, 기존 `?lab=1` 호환)에서만 업데이트 내역 창을 엽니다.

---

## 라이선스

MIT License — 자유롭게 사용, 수정, 배포할 수 있습니다.

운영·장애 대응 기준은 [OPERATIONS.md](./OPERATIONS.md), 수동 출시 승인은 [qa/manual-release-evidence-template.md](./qa/manual-release-evidence-template.md)를 사용합니다.

© 2026 sysmetrix
