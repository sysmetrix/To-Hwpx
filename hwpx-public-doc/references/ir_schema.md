# IR(중간 표현) 스키마

모든 입력은 이 모양으로 바뀐 뒤 HWPX가 된다. 보통은 Markdown으로 충분하다. 합친 칸, 글자색, 한글 수식처럼 Markdown으로 적을 수 없는 것이 있을 때만 직접 쓴다.

```bash
node scripts/tohwpx.mjs 문서.json --json-ir -o 문서.hwpx
```

모르는 `type`이나 잘못된 모양은 `blocks[3].rows[1][0]`처럼 위치를 적은 오류로 거절한다.

## 최상위

| 이름 | 뜻 |
|---|---|
| `title` | 문서 맨 앞에 찍는 제목. 없거나 비우면 찍지 않는다 |
| `doc_type` | `plain`(기본) 또는 `titleblock`(제목 표지) |
| `summary`, `keywords` | 한글 문서 정보에만 기록하는 글. 본문에는 나오지 않는다 |
| `blocks` | 본문 블록 배열. 필수 |

문장을 고치거나 말투를 바꾸는 기능은 없다. 쓴 글이 그대로 들어간다.

## 블록

| `type` | 내용 |
|---|---|
| `heading` | `level` 1~6, `text` 또는 `runs`. 한글의 개요로 들어간다 |
| `para` | `text` 또는 `runs` |
| `list` | `items`: 글자 또는 `{text, runs, level(0부터), ordered, marker, task, checked}` |
| `table` | `header`(선택), `rows`. 칸은 글자 또는 `{text, runs, colSpan, rowSpan, align, blocks}`. `align`(`left`·`center`·`right`)이 없으면 머리행은 가운데, 숫자는 오른쪽, 글은 왼쪽 |
| `quote` | `text`·`runs` 또는 `blocks` |
| `code` | `text`, `lang`(선택) |
| `image` | `data`(base64 PNG·JPG·GIF·BMP·EMF·WMF), `alt`. `binName`·`mimeType`·`widthHwp`·`heightHwp`는 생략하면 채운다 |
| `chart` | `xml`(오피스 차트 XML `c:chartSpace`), `widthHwp`·`heightHwp`(선택). 한글에서 편집할 수 있는 차트가 된다. 숫자를 읽을 수 있게 값 표를 함께 넣는다 |
| `hr`, `blank` | 구분선, 빈 줄 |
| `section` | 이 자리부터 새 구역. `columns`, `header`, `footer`, `pageNumber`(`left`·`center`·`right`), `pageStart`(시작 쪽 번호), `firstPage`·`evenPage`(아래). 새 쪽에서 시작하고, `continuous: true`면 같은 쪽에서 단만 바꾼다. 앞 구역 값을 이어받지 않으므로 계속 쓸 머리말은 다시 적는다 |

어느 블록이든 `breakBefore: "page"`(쪽 나눔) 또는 `"column"`(단 나눔)을 붙일 수 있다. 첫 구역의 `columns`·`header`·`footer`·`pageNumber`·`pageStart`·`firstPage`·`evenPage`는 최상위에 적는다. `columns`는 `{count, gapHwp, line, sizes: [{width, gap}], balanced}`이고 길이 단위는 1/7200인치다(1mm ≈ 283).

`firstPage`(구역의 첫 쪽)와 `evenPage`(짝수 쪽)는 `{header, footer, pageNumber}`이고 **다른 쪽과 다른 것만** 적는다. 빠진 키는 다른 쪽과 같다는 뜻이고, `""`와 `"none"`은 비운다는 뜻이다. 표지에 머리말과 쪽 번호를 빼려면 `"firstPage": {"header": "", "footer": "", "pageNumber": "none"}`. 첫 쪽에 글을 적으면 한글에서는 그 쪽의 글상자가 된다. `continuous` 구역의 `firstPage`는 쓰지 않는다.

머리말·꼬리말을 가운데나 오른쪽에 맞추거나 로고를 넣으려면 `header`·`footer` 옆에 `headerBlocks`·`footerBlocks`를 함께 적는다. 최상위, `section`, `firstPage`, `evenPage`에 쓸 수 있고 원소는 두 가지다. `{type:"para", text, align}`와 `{type:"image", data, align, widthHwp, heightHwp}`. 그림에 `place: {xHwp, yHwp, behind}`를 적으면 종이 왼쪽 위에서 잰 자리에 띄운다. `header`에는 같은 글을 그대로 적어 둔다(되읽기와 미리보기가 쓴다). `firstPage`·`evenPage`에 글만 적으면 다른 쪽의 맞춤과 그림을 물려받지 않는다.

원본 모양을 옮기려고 HWP·HWPX·DOCX·ODT·RTF 입력은 다음 값을 더 쓴다. 직접 IR을 쓸 때는 필요 없다. DOCX·ODT·RTF의 `paraShape`·`paraGap`(그림만 있던 문단의 `{prevHwp, nextHwp}`)·`styleCellMarginsHwp`·`lastLineLeadHwp`는 `paragraphSpacing: 'source'`일 때만 쓴다. `paraShape`(문단·제목·빈 줄·목록 항목의 `{align, leftHwp, rightHwp, intentHwp, prevHwp, nextHwp, spacingType, spacing, hang, tabs}`, `tabs`는 `{items:[{posHwp, type, leader}], autoRight}`)와 제목의 `keepRunFormat`은 `preserveSourceTypography`일 때, 제목의 `sourceRuns`(원본 글자 모양의 run 배열)는 거기에 `headingStyle: 'source'`까지 있을 때, 칸의 `borders`(네 변의 `{type, width, color}`)는 DOCX·ODT·RTF 입력도 적으며 표 스타일이 `standard`일 때 쓴다. 목록 항목의 `bullet`은 글머리표 글자다. run의 `typeface`는 문서의 `typefaces`(`{fonts, ratio, spacing, relSz, offset}`, 값은 한글·영문·한자·일본어·기타·기호·사용자 순서 7개) 번호이고 `preserveSourceFonts`일 때 쓴다. 왼쪽 정렬 표의 `offsetHwp`는 본문 왼쪽 끝에서 떨어진 거리다. 표의 `outMarginHwp`(`{top, bottom}`)는 원본 표의 위아래 바깥 여백이고, 없으면 아래 3mm를 쓴다.

합친 칸에 가려지는 자리는 행에서 뺀다. 칸 안에 문단·목록·표를 넣으려면 `blocks`를 쓴다.

## 글자 조각(run)

`{text, bold, italic, underline, strike, script, code, color, href, title, footnote, equation}`

- `color`는 `#RRGGBB`.
- `script`는 `"super"`(위 첨자)나 `"sub"`(아래 첨자). 다른 값은 거절한다. 예: `[{"text": "CO"}, {"text": "2", "script": "sub"}]`. `²`·`₂` 같은 글자는 그대로 써도 된다.
- 제목 블록은 `text`만 쓴다. 첨자가 있을 때만 `runs`를 함께 적으면 그 자리가 첨자가 된다. 문서 제목의 첨자는 최상위 `titleRuns`에 적고, 이은 글이 `title`과 다르면 무시한다.
- `href`는 `http:`, `https:`, `mailto:`만 링크가 된다. 그 밖의 주소는 글만 남는다.
- `footnote`는 각주에 들어갈 글이다.
- `equation`은 한글 수식 스크립트이고 `text`에는 원문(LaTeX)을 둔다. Markdown의 `$…$`는 자동으로 바뀐다.

## 예

```json
{
  "title": "2026년 사업 운영계획",
  "blocks": [
    {"type": "heading", "level": 1, "text": "1. 목적"},
    {"type": "para", "runs": [{"text": "사업을 "}, {"text": "효율적으로", "bold": true}, {"text": " 추진하고자 함."}]},
    {"type": "list", "items": ["기간: 3월~11월", {"text": "장소: 본관", "level": 1}]},
    {"type": "table", "header": ["부서", "인원"], "rows": [[{"text": "합계 15명", "colSpan": 2}], ["기획팀", "3명"]]}
  ]
}
```

렌더러 내부의 `image-source`(아직 읽지 않은 그림)는 입력 처리 단계에서만 쓰며 렌더러에 넘기지 않는다.
