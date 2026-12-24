# QA Fixtures

브라우저 로컬 변환 회귀 테스트용 작은 입력 파일입니다.

## 종합 회귀 입력 + 자동 게이트

- `md_hwpx_test.md` — H1~H6·중첩목록·태스크리스트·표·코드블록·취소선·밑줄·HTML인라인·HR 종합 입력
- `tests/fixtures/script.*` — 위·아래 첨자(본문·제목·목록·표 칸·링크)
- `sample.docx` — 제목(영문/한글/outlineLvl) + 굵게/기울임/밑줄/취소선/글자색 DOCX 입력
- `docx_table_test.docx` — 가로/세로 병합 + **중첩 표** + 일반 표 DOCX 입력 (표 격자 무결성 회귀 방지)
- `docx_image_test.docx` — **본문 이미지(PNG)** 가 든 DOCX (그림 hp:pic·content.hpf 선언·BinData 회귀 방지 — 한글에서 열리는지 확인)
- `md_link_image_test.md` — Markdown 본문/굵은 링크, 위험 URL 비활성화, data URL 그림 4단 연결, 상대경로 이미지 fallback 회귀
- `../samples/*.hwpx` — 위 입력의 변환 통과본(참고용, 한컴오피스로 직접 열어 시각 확인)
- 자동 검증: 저장소 루트에서 `node qa/gate.js qa/fixtures/md_hwpx_test.md` 및 `node qa/gate.js qa/fixtures/md_link_image_test.md` (①~⑨ 모두 PASS면 exit 0). 사용법은 `qa/gate.js` 상단 주석 참고.
  - ⑥ 표 격자 무결성: 모든 표의 (행,열)이 span 반영 시 정확히 1회 덮이는지 검사 — 중첩 표 누수·들쭉날쭉한 행이 만드는 "한컴이 안 열리는 깨진 표" 차단
  - ⑨ ZIP CRC32 무결성: `JSZip.loadAsync(buf, {checkCRC32:true})`로 모든 엔트리를 실제로 압축 해제해 저장된 CRC32와 대조 — well-formed 검사보다 먼저 생성 과정의 손상을 잡는다(python-hwpx의 `archive.testzip()` 대조 확인)

## 포맷별 수동 케이스

텍스트 계열은 이 폴더의 파일을 직접 업로드합니다.
DOCX/XLSX/HWPX는 실제 오피스 문서 구조가 필요하므로 아래 수동 케이스를 함께 사용합니다.

- DOCX: 제목, 본문, 표, 굵게/기울임, 이미지 1개가 있는 문서를 만들고 이미지가 HWPX에 포함되는지 확인
- XLSX: 표, 숫자, 긴 한글 셀, 빈 셀, 병합 칸, 둘째 시트를 포함
- HWPX: 이 앱에서 생성한 HWPX를 다시 업로드해 텍스트 재추출 가능 여부 확인
- HWP: HWP5 바이너리 파일을 업로드해 변환 안내 메시지 확인
- 손상 ZIP: 임의 텍스트 파일의 확장자를 `.docx`로 바꾸어 파싱 실패가 HWPX 생성으로 이어지지 않는지 확인

`tests/fixtures/`의 자동 golden 입력에는 UTF-8/EUC-KR TXT, 여러 시트·병합·수식 표시값 XLSX, 일반/IR JSON이 포함된다. `tests/make-xlsx-fixture.js`는 최소 OOXML XLSX를 재현 가능하게 생성한다. EPUB 2·3 표본은 `tests/make-epub-fixtures.js`가 만든다.
- 대용량: 텍스트 100MB 초과, 바이너리 50MB 초과 파일로 사전 차단 메시지 확인
