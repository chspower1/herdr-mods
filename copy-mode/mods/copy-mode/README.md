# copy-mode

tmux `mode-keys vi` 스타일의 **다중 pane 독립 카피모드**. 원본 라이브 터미널(ANSI 색상 포함)을 그대로 유지한 채 각 pane 상단 헤더에서 독립적으로 이동·검색·선택·복사한다.

- 레이아웃: 사용 중인 개인 레이아웃의 `pane.header.content.mod`에 `copy-mode`를 연결합니다. 설치 방법은 [RECIPE.md](../../RECIPE.md)를 참고하세요.
- 열기/닫기: `ctrl-shift-[` (keys.json `terminal` 섹션 `copy-mode.toggle`) 또는 팔레트 "Copy mode"
- 종료: `q`, `Esc`(대기 키 → 선택 → 하이라이트 → 종료), `i`/`a`(normal에서), `Enter`(복사 후 종료), 다시 `ctrl-shift-[`
- 종료하면 해당 pane의 선택을 지우고 스크롤 위치를 연 시점으로 되돌린다.

## 다중 pane 독립 동작 & pane 영역 상단 헤더

- **pane 자체 상단 헤더**: 카피모드를 켠 pane의 상단 제목줄 자체가 카피모드 헤더(`COPY`/`VISUAL`/`V-LINE`/`YANK`, 검색 프롬프트, 현재 줄·선택 줄 수, `×`)로 바뀐다. 탭 바나 다른 pane을 가리지 않는다.
- **자동 유지·자동 복귀**: 1pane이 카피모드인 채 2pane으로 이동(`alt-h/j/k/l`, 클릭, 탭·스페이스 전환)하면 1pane의 스크롤·커서·선택이 그대로 유지되고 1pane 제목줄에 `● COPY · L374 ×` 배지가 표시된다. 2pane에서는 일반 작업을 하거나 2pane에도 별도 카피모드를 동시에 켤 수 있으며, 1pane으로 돌아오면 자동으로 카피모드가 재개된다.
- **`Tab` 안전 처리**: 앱 포커스 이동 키인 `Tab`을 눌러도 포커스가 빠져 먹통이 되지 않는다.

## 이동 / 검색 / 복사

| 키 | 동작 |
|---|---|
| `h j k l`, 방향키, `w b e` / `W B E` / `ge gE`, `0 ^ $`, `gg G {n}G :{n}`, `H M L` | 이동 (카운트 `5j` 등 지원) |
| `ctrl-u/d`, `ctrl-b/f`, PgUp/PgDn, `ctrl-y/e`, `zz zt zb`, `{ }`, `%`, `f F t T ; ,`, `m` / `` ` `` | 스크롤·점프·마크 |
| `/` `?`, `↑↓`(기록), `ctrl-r`(정규식), `n N`, `* #` | 스크롤백 전체 증분 검색 (smartcase, 한글 지원) |
| `v` `Space` / `V` / `o` | 문자 선택 / 줄 선택 / 양 끝 교체 |
| `y`, `yy`, `Y`, `D`, `y{motion}`, `yi/ya{obj}` | 복사 후 **카피모드 유지** (비주얼 선택만 해제) |
| `Enter` | 선택(또는 현재 줄) 복사 후 **현재 pane 카피모드 종료** |

텍스트 객체: `w W` 단어, `" ' `` ` 따옴표, `( b [ { B <` 괄호(여러 줄), `l` 줄, `p` 문단, `u` URL.

## 하이라이트 색

카피모드 pane에 포커스가 있을 때만 앰버(노멀)/블루(비주얼) 선택 색을 적용하고, 일반 pane으로 옮기거나 종료하면 원래 테마 색으로 즉시 복구한다.

## 개발

```sh
node motion.test.mjs   # 이동·객체·검색·추출 로직
node main.test.mjs     # 다중 pane 헤더 세션·포커스 전환 테스트
herdr-app check ~/.config/herdr-app/mods/copy-mode
```
