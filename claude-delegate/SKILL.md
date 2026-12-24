---
name: claude-delegate
description: Analyze existing UI, create and version private Claude Design mockups, and implement a selected board. Ask how to proceed on usage limits. Delegate scoped implementation or code review to the user's Claude Code subscription, including parallel sessions and follow-ups. Check the subscription's remaining five-hour usage on request.
---

# Claude에게 구현, 검토, 디자인 위임

“Claude에게 이 버그 수정을 맡겨줘”, “클로드로 이 변경을 리뷰해줘” 또는 `$claude-delegate`와 함께 지정된 작업을 받으면 Codex가 작업 준비부터 결과 검증·통합까지 맡는다. 위임 요청은 해당 작업에 필요한 파일·적용 지침을 사용자의 Anthropic Claude Code 구독 세션으로 보내는 권한을 포함한다. 같은 작업에서 이미 허용한 범위를 다시 묻지 않는다. 스킬 설치·수정이나 일반 개발 요청만으로 외부 전송을 시작하지 않는다.

## 사용량 제한과 사용자 선택

모든 명령에서 종료 코드와 JSON을 함께 확인한다. `decision.requiresUserDecision`이 참이면 완료된 결과와 진행 중이던 작업을 보존하고 추가 Claude 호출을 멈춘다. `decision.summary`, 확인된 초기화 시각, 완료 및 미완료 작업을 먼저 알려 준다. 429만으로 사용량 소진이나 초기화 시간을 단정하지 않는다.

반드시 사용자에게 **어떻게 이어갈까요?** 라고 묻고 다음 선택지를 한 번에 제공한다. 자동 재호출, 결제, API 키 전환, 재예약을 하지 않는다.

1. 제한이 풀린 뒤 미완료 작업만 Claude로 재개
2. 지금 Codex로 처리 가능한 작업만 계속
3. 현재 결과를 보관하고 중단

답변이 올 때까지 해당 작업을 진행하지 않는다. 시간과 재개 승인이 확인되면 원래 범위와 최신 파일을 대조한다. 배치는 미완료 항목만 새 요청으로 만들고 이미 검증 대기 중인 결과는 재호출하지 않는다. 디자인은 기존 캔버스와 업로드 여부부터 확인한다. Codex로 전환할 때도 Claude 전용 캔버스에 쓸 수 없는 경우 이를 알려 주고 별도 외부 서비스로 전송하지 않는다.

## 디자인 모드

새 시안, 기존 프로젝트 기반 시안, 파생안, 수정, 버전 비교와 복구, 선택안 구현에는 [디자인 작업 절차](references/design.md)를 읽는다. 검토만 요청했으면 시안을 생성하지 않는다. 기존 앱의 경우 `design-analyze`로 필요한 UI 영역만 분석하고 `project`에 같은 범위를 지정한다. 사용자 요청 수량은 `count`에 넣는다.

```text
node <skill>/scripts/claude-review.mjs design --request <design.json> [--out <new-directory>]
```

비공개 캔버스를 사용하고 외부 공유는 하지 않는다. 직접 편집한 내용은 `sync`로 확인한다. 시안 추가는 `append`, 명시적 수정은 `revise`, 선택한 과거 보드 복구는 `restore`다. 브라우저에서 실제 화면을 확인하고 `design-verify`로 검증한 뒤, 사용자가 구현을 요청한 경우에만 선택한 보드를 `design` 필드로 구현 요청에 연결한다. 실행 기록을 공개 저장소에 커밋하지 않는다.

## 작업 준비

- Codex가 저장소 루트, 필요한 UTF-8 파일과 적용 지침을 확인하고 요청 JSON을 작성한다. 비밀값과 무관한 파일은 제외한다. 현재 파일 내용이 전송되므로 변경 전후 비교가 필요하면 관련 diff도 포함한다.
- `authorization`에는 실제 위임 요청을 기록한다. `conversationInstructions`에는 사용자 요구와 해당 파일에 적용할 전달 가능한 제약을 담는다. 숨겨진 시스템·개발자 프롬프트는 제외한다.
- `fallbackNames`에는 유효 Codex 설정의 `project_doc_fallback_filenames`를 순서대로 넣고, 없으면 빈 배열을 쓴다. 실행기가 전역 AGENTS 및 각 파일에 적용되는 상위·하위 디렉터리 지침을 수집한다.
- 검토는 기본 `review` 모드다. 자료 누락으로 검토가 막힐 수 있으므로 검토 범위와 필요한 파일을 지정한다. 구현은 [구현 모드](references/implementation.md)에 따라 설계, 완료 조건, 수정 가능 파일과 테스트를 지정한다. 새 파일도 미리 선언할 수 있다.

검토 요청 예시

```json
{
  "root": "C:/work/example",
  "files": ["src/parser.js", "test/parser.test.js"],
  "task": "파서 변경으로 기존 입력 처리에 회귀가 있는지 검토한다.",
  "conversationInstructions": "기존 공개 API를 유지한다. 발견 사항마다 파일과 줄을 제시한다.",
  "authorization": "Claude에게 파서 변경을 리뷰시켜줘",
  "fallbackNames": []
}
```

## 실행과 회수

이 파일을 기준으로 실행기를 찾는다. 작업을 준비하거나 실행할 때 스킬 폴더의 `model-config.json`에서 `model`을 읽는다. 기본 모델은 `opus`다. 추론 강도는 CLI 기본값을 쓴다. 단일 실행이나 병렬 호출 묶음마다 공식 CLI 업데이트와 버전 확인, 구독 로그인 확인을 한 번 수행한다.

```text
node <skill>/scripts/claude-review.mjs delegate --request <request.json>
```

요청 파일은 버전 관리 밖에 둔다. UTF-8 JSON을 표준 입력으로 보내려면 `--request -`를 쓴다. 기본 작업 디렉터리는 OS 임시 디렉터리 아래에 매번 새로 만들어진다. 실행기는 모델과 디렉터리를 stderr에 알린다. 결과는 작업 디렉터리의 `attempt-1/result.json`에 남는다. 검토의 완료·부분 완료·차단 결과와 구현의 `pending_verification`·`partial`·`blocked`·`needs_assessment` 결과는 stdout에서도 확인할 수 있다. `partial`, `blocked`, `needs_assessment`의 종료 코드는 `1`이다. 장시간 실행은 같은 프로세스를 기다린다. 전송 전에 패킷을 점검하려면 아래 두 명령으로 나눠 실행한다.

```text
node <skill>/scripts/claude-review.mjs prepare --request <request.json> --out <new-run-directory>
node <skill>/scripts/claude-review.mjs run --run <run-directory>
```

검토와 구현 모두 Claude가 위임 범위에서 계정 MCP 커넥터, 활성 Claude Code 플러그인의 도구와 스킬, 개인 스킬을 자율적으로 선택한다. 매번 사용할 도구를 지정할 필요는 없다. 사용자 설정과 자동 권한 심사를 사용하므로 사용자 범위의 다른 MCP도 표시될 수 있다. 검토는 읽기 전용으로 진행하고 구현 파일 작업과 테스트는 전용 MCP를 통해 수행한다. 외부 변경, 메시지 발송, 다른 서비스에 비공개 자료 전송은 별도 명시적 승인이 필요하다.

임시 디렉터리에서 실행하므로 원본 프로젝트에만 설치한 확장은 자동으로 가져오지 않는다. 개인 CLAUDE.md, 훅, 내장 셸·파일 도구는 제외한다. 해당 기능이나 대화형 인증이 필요한 확장은 제한될 수 있다. 사용량 조회는 확장을 로드하지 않는다. 실행 파일을 직접 지정해야 할 때는 `--claude`에 네이티브 실행 파일 또는 JS 진입점의 절대 경로를 준다.

검토의 `reviewOutcome`과 `reviewFindings`를 확인하고 `review`를 원본과 대조한다. `reviewed`는 요청 범위의 검토가 끝났다는 뜻이며 발견 사항 배열이 비어 있을 수 있다. `partial`이면 검토한 범위와 빠진 자료를 확인하고, `blocked`이면 검토를 막은 이유를 회수한다. 검토가 통합의 선행 조건인 경우 `reviewed`를 확인하고 발견 사항을 처리한 뒤 진행한다.

구현에서는 `cliStatus`, `implementation.outcome`, 실제 변경과 테스트를 확인한다. `pending_verification`이면 [구현 검증 절차](references/implementation.md#codex-verification-and-integration)에 따라 프로젝트에서 완료 조건을 확인하고 `verify`에 `verified` 또는 `rejected`를 근거와 함께 명시한다. 브라우저 작업은 사용자의 브라우저 지침에 따라 Codex가 수행한다. 커밋은 요청 범위에 포함될 때만 수행하고 메시지는 한국어로 작성한다.

인증·할당량·업데이트·시간 초과 오류는 같은 호출을 자동 반복하지 않는다. 실행 디렉터리의 `attempt-1/result.json`과 해당 단계의 로그로 원인을 확인한다. 재로그인이 필요하면 사용자에게 구체적으로 알린다. 인증이 복구되고 사용자가 계속하기를 요청하면 기존 기록을 보존하고 새 작업으로 진행한다. 다른 인증 방식이나 과금 경로로 전환하지 않는다.

## 여러 Claude 세션에 병렬 위임

“클로드 세션 3개로 병렬 리뷰해줘”처럼 요청받으면 독립적으로 검증할 수 있는 작업으로 나누고 각 세션에 역할, 완료 조건과 필요한 파일을 지정한다. 사용자가 정한 동시 실행 수를 전달한다. 읽기 전용 파일은 공유할 수 있다. 실행기는 CLI 호출 전에 정규화된 쓰기 경로의 충돌을 검사한다. 동시 실행 수가 `1`이어도 배치의 스냅샷은 함께 준비된다. 같은 파일을 순차 수정하거나 앞 작업이 바꾼 파일을 읽어야 하면 선행 변경을 검증·반영한 뒤 다음 작업을 새로 준비한다.

```text
node <skill>/scripts/claude-review.mjs delegate-batch --request <batch.json> --concurrency 3
node <skill>/scripts/claude-review.mjs status <batch-directory>
```

`batch.json`은 `{"requests":[{"id":"api-review","request":{…}},{"id":"tests-review","request":{…}}]}` 형식이다. 각 `request`는 위의 단일 요청과 같은 객체이며, 검토와 구현을 섞을 수 있다. ID는 알파벳 또는 숫자로 시작하는 1–64자의 알파벳, 숫자, `-`, `_` 조합이며 배치에서 고유해야 한다. `--concurrency`는 동시 실행 상한이며 기본값은 `3`이다. `--request -`과 `--out <new-directory>`도 사용할 수 있다.

배치 디렉터리의 `result.json`은 첫 모델 호출 전에 작업 ID와 디렉터리를 기록하고 진행에 따라 갱신된다. 실행 중이나 실행기가 종료된 뒤 `status`로 상태를 조회하고 각 `resultFile`에서 결과를 회수한다. 실행기가 중간에 종료되면 최종 기록이 있는 작업은 복구하고, 결과가 끊긴 작업은 `interrupted`, 시작하지 않은 작업은 `queued`로 표시한다. `status`는 조회만 수행한다. Codex가 회수한 기록을 검토한 뒤 필요한 작업만 새로 위임한다.

공통 CLI 확인이 실패하면 대기 작업을 `blocked`로 기록한다. 실행 중에 CLI가 인증 오류 `401` 또는 요청 제한 `429`를 반환하면 대기 작업의 배정을 멈추고 진행 중인 세션의 결과를 기다린다. 개별 테스트 실패나 작업의 `blocked`는 다른 작업과 독립적으로 처리한다. 배치 종료 코드 `0`은 모든 리뷰가 완료됐고 구현은 Codex 검증을 기다리는 상태임을 뜻한다. 종료 코드 `1`에서는 `partial`, `needs_assessment` 또는 `failed` 요약과 각 작업의 사유를 확인한다. 이후 `status` 조회에는 구현 작업의 최신 `verified` 또는 `rejected` 판정이 반영된다. 공통 업데이트 기록은 `update.json`에서 확인한다.

## 구현 판정과 후속 작업

실행 성공 여부는 `cliStatus`, 구현 보고는 `implementation.outcome`, 검증 단계는 `status`로 확인한다. 격리된 결과의 `integrated: false`는 자동 통합되지 않았다는 뜻이다.

- 자동 생성 파일, 선택 자료, 사전에 통합 환경에서 수행하기로 한 테스트는 `followUpActions`에 기록한다. `warnings`도 함께 확인한다. 구현과 필수 테스트가 완료되면 검증 대기로 두고 통합 환경에서 필요한 조치를 수행한다.
- 범위 부족으로 일부만 끝났으면 `partial`, 필수 자료 부족으로 진행할 수 없으면 `blocked`다. 보존된 변경을 확인하고 미완료 범위만 새로 위임한다.
- 완료 보고에 필수 자료 요청이 섞이면 `REPORT_CONFLICT` 경고와 함께 `needs_assessment`로 보류한다. `rawReport`, 변경분, 테스트를 대조한다. 필수 자료가 필요하면 후속 위임하고, 모두 선택 사항으로 확인되면 [판정 근거를 포함해 검증](references/implementation.md#codex-verification-and-integration)한다. 자동 재호출하지 않는다.
- 필수 테스트 실패와 범위 위반은 통합을 차단한다. 변경분과 실패 로그를 확인하고 필요한 수정만 지시한다.
- 배치의 `failureCounts`는 보류와 차단을 포함한 미완료 사유별 건수이고 `followUpCount`는 보고된 후속 작업 수다. 트레이 작업 이력에서 후속 작업과 경고 건수를 확인한다.

## 후속 위임

리뷰가 `partial`·`blocked`이거나 구현이 `partial`·`blocked`이면 결과의 `requestedFiles`를 확인한다. 예를 들어 `[{"path":"src/caller.ts","reason":"파서 반환값을 호출자가 어떻게 처리하는지 확인해야 합니다."}]`는 읽기 자료 요청이다. Codex가 필요성, 전송 범위와 파일 내용을 확인한 뒤 적절한 파일만 다음 요청의 `files`에 추가한다. 쓰기 권한은 별도로 판단한다. 이전 형식의 결과에 이 필드가 없으면 차단 사유를 확인한다.

후속 `delegate` 또는 `delegate-batch` 요청에는 `parentTaskId`, `parentRun`(이전 작업 디렉터리의 절대 경로), `handoff`를 함께 넣는다. 인계에는 채택한 변경, 검증에서 실패한 테스트와 다음 지시를 적는다. 각 실행은 현재 파일로 작업 사본을 준비하고 결과·테스트를 새로 기록한다.

- **선별 위임**은 새 구현 요청에 `"followUpIndexes":[0,2]`처럼 부모의 `followUpActions`에서 선택한 번호를 0부터 지정한다. 선택 항목만 `selectedActions`로 전달한다. 작업 설명과 완료 조건을 해당 범위로 좁히고 파일과 권한은 별도로 지정한다.
- **일반 후속 작업**은 기본값인 `"sessionMode":"fresh"`를 사용한다. 선별한 인계와 현재 파일을 새 세션에 전달한다. 추가 자료를 포함하거나 작업 범위가 바뀌면 이 방식을 사용한다.
- **같은 작업을 여러 차례 보완할 예정**이면 최초 요청에 `"sessionMode":"save"`를 지정한다. Claude CLI가 대화 이력을 로컬에 저장한다. Codex 검증 후 기존 작업 설명은 유지하고 보완 지시를 `handoff`에 넣어 `"sessionMode":"resume"`으로 호출한다. 실행기는 직전 결과의 세션에서 분기해 부모와 병렬 후속 작업의 이력을 보존한다. 계속 이어갈 때는 방금 끝난 작업을 부모로 지정한다.
- 재개 시 저장소·작업·승인·모델·적용 지침·읽기/쓰기 파일 목록·테스트와 구현 조건이 일치해야 한다. 같은 파일의 내용은 갱신할 수 있다. 이전 실행이 기본 모드였거나 저장된 이력을 사용할 수 없으면 Codex가 결과를 확인한 뒤 `fresh`로 인계한다.

## 장애 처리와 복구

Claude 세션에는 실행 시간 제한이 없다. 5분간 Claude 진행 이벤트와 구현 도구 기록이 없으면 `idle`로 경고한다. 작업을 자동 종료하지 않는다. 경고를 받으면 상태와 마지막 활동을 알리고, 사용자가 중단을 요청한 경우에만 중단한다.

```text
node <skill>/scripts/claude-review.mjs status <작업 또는 배치 디렉터리>
node <skill>/scripts/claude-review.mjs stop <개별 작업 디렉터리>
node <skill>/scripts/claude-review.mjs recover <개별 작업 디렉터리>
```

- 종료 코드와 JSON을 함께 읽고 실패 시 `category`, `error`, `unfinished`, 재시도 횟수, 보존 경로를 사용자에게 요약한다. 배치의 개별 작업은 `results[].directory`로 찾는다. 실행기가 사라졌으면 `status`로 중단 여부와 남은 자식 프로세스를 확인한다. 자식이 살아 있으면 중복 실행하지 않는다.
- 일반 검토·구현에서 진행 기록이 없는 초기 네트워크 장애 또는 일시적 서비스 오류만 2초 뒤 한 번 재시도한다. 세션 저장·분기, 디자인, 인증·사용량 제한 및 수동 중단은 자동 재시도 대상에서 제외한다. 사용량 제한은 위의 사용자 선택 절차를 따른다.
- 사용자가 재개를 요청하면 실패·중단·부분 완료된 작업만 `recover`로 새 디렉터리에서 실행한다. 원본과 지침이 달라지면 중단하고 현재 파일 기준의 새 요청을 준비한다. 이전 실행의 출력과 작업 사본은 신뢰하지 말고 검증한다. 검토·구현은 새 세션에서 진행하며 기존 허용 범위의 변경분과 이전 응답 일부를 참고한다. 구현은 다시 테스트하고 검증한 뒤 반영한다. 디자인은 미완료 생성의 기존 빈 캔버스만 재개하며 다른 경우 먼저 동기화한다.
- 트레이 우클릭의 **작업 관리 및 이력**에서 중단과 재개가 가능하다. 트레이에서 재개한 결과는 이전 작업의 `status`에 기록된 `nextRun` 경로에서 확인한다. 원래 배치의 결과는 보존한다. 이력 요약은 14일간 표시하며 작업 디렉터리의 원본 기록과 별개다. 이벤트 파일에는 비공개 정보가 포함될 수 있으므로 공유하거나 커밋하지 않는다.

## Windows 작업 현황

Codex 채팅에서 위임하면 Windows 시스템 트레이의 **Claude 작업 현황** 아이콘이 자동으로 시작된다. 아이콘을 클릭하면 채팅별 실행 수와 대기 수가 표시된다. CLI 준비가 진행 중인 작업은 대기로, 실제 Claude 세션은 실행 중으로 표시한다. 작업이 끝나도 트레이 아이콘이 남으며, 클릭하면 패널에 **휴식 중**이 표시된다. 아이콘이 알림 영역에 바로 보이지 않으면 숨겨진 아이콘 목록에서 찾을 수 있다. 패널은 바깥을 클릭하거나 Esc로 닫는다. 트레이 메뉴에서 모니터를 종료해도 위임 작업은 계속된다. 채팅 제목을 읽을 수 없으면 채팅 ID로 표시한다.

트레이 아이콘이나 패널을 우클릭하면 테마(시스템 설정, Claude 밝게, Claude 어둡게, T1, Minty)와 **가로형 미니바**를 선택할 수 있다. 트레이, 미니바와 상세 패널에 Claude의 기존 픽셀 캐릭터, T1의 빨간 날개 캐릭터 또는 Minty의 민트 슬라임이 표시된다. 시스템 설정은 Windows의 밝기 모드에 맞춰 Claude 테마를 적용한다. 미니바는 실행 수와 대기 수, Codex와 Claude의 잔여율과 초기화까지 남은 시간을 표시한다. 두 한도가 있으면 서비스별로 5시간, 주간 순서로 나란히 표시한다. 막대는 첫 번째 한도의 잔여율이며 마우스를 올리면 기간별 수치를 확인할 수 있다. 미니바를 켜면 다른 창 위에 표시된다. 하단 작업 표시줄까지 드래그하면 그 안에 세로로 정렬된다. Shift를 누른 채 클릭하면 이번에 켜 둔 동안만 고정 상태를 전환한다. 클릭하면 상세 패널이 열리고 바깥을 클릭하거나 Esc를 누르면 미니바로 돌아간다. 미니바에서 Esc를 누르거나 메뉴의 체크를 해제하면 트레이로 숨긴다. 모니터를 다시 시작하면 미니바 사용 여부와 위치를 기억하고 다시 맨 위에 표시한다.

## Claude 5시간 사용량 확인

Windows 트레이 패널이나 미니바를 열면 Codex와 Claude의 사용률과 초기화 시각을 각각 조회한다. 상세 패널 또는 작업 중인 미니바는 1분, 유휴 미니바는 5분 간격으로 갱신한다. 초기화 시각이 지나면 1분 간격으로 확인하고, 연속 실패 시에는 서비스별로 2분, 4분, 최대 8분까지 재시도 간격을 늘린다. Codex는 로그인된 CLI의 `account/rateLimits/read`를 사용하며, 단독 조회는 `node <skill>/scripts/codex-usage.mjs`로 실행한다.

“클로드 5h 얼마나 남았어?”처럼 요청받으면 `node <skill>/scripts/claude-review.mjs usage`를 실행한다. 이 명령은 기존 구독 로그인을 확인한 뒤 Claude Code의 비대화형 `/usage`를 호출해 `Current session`의 사용률, 잔여율, 리셋 시각을 JSON으로 반환한다. 조회는 모델 호출이나 CLI 업데이트 없이 실행하며, 위임 전후에도 사용자가 조회를 요청한 시점에만 실행한다.

`remainingPercentage`와 `resetLabel`을 사용자에게 알려 준다. `stale`이 참이면 Claude가 마지막으로 확인한 값임을 표시한다. 5시간 사용률이 없거나 오류가 나면 화면에 없는 값을 추정하지 않고 조회 상태를 알린다. [Claude Code 사용량 명령](https://code.claude.com/docs/en/costs#using-the-usage-command)
