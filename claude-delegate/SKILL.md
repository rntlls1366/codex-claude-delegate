---
name: claude-delegate
description: Delegate scoped implementation or code review to the user's Claude Code subscription, including parallel sessions and follow-ups. Check the subscription's remaining five-hour usage on request.
---

# Claude에게 개발 작업 위임

“Claude에게 이 버그 수정을 맡겨줘”, “클로드로 이 변경을 리뷰해줘” 또는 `$claude-delegate`와 함께 지정된 작업을 받으면 Codex가 작업 준비부터 결과 검증·통합까지 맡는다. 위임 요청은 해당 작업에 필요한 파일·적용 지침을 사용자의 Anthropic Claude Code 구독 세션으로 보내는 권한을 포함한다. 같은 작업에서 이미 허용한 범위를 다시 묻지 않는다. 스킬 설치·수정이나 일반 개발 요청만으로 외부 전송을 시작하지 않는다.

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

이 파일을 기준으로 실행기를 찾는다. 기본 모델 설정 파일은 설치된 스킬 폴더의 `.env`다. 최초 설치 후 같은 폴더의 `.env.example`을 `.env`로 복사하고 `CLAUDE_MODEL`을 설정한다. 실행기는 `model-config.json`의 상대 경로를 해당 설정 파일이 있는 폴더를 기준으로 해석한다. 추론 강도는 CLI 기본값을 쓴다. 단일 실행이나 병렬 호출 묶음마다 공식 CLI 업데이트와 버전 확인, 구독 로그인 확인을 한 번 수행한다.

```text
node <skill>/scripts/claude-review.mjs delegate --request <request.json>
```

요청 파일은 버전 관리 밖에 둔다. UTF-8 JSON을 표준 입력으로 보내려면 `--request -`를 쓴다. 기본 작업 디렉터리는 OS 임시 디렉터리 아래에 매번 새로 만들어진다. 실행기는 모델과 디렉터리를 stderr에 알린다. 결과는 작업 디렉터리의 `attempt-1/result.json`에 남는다. 검토의 완료·부분 완료·차단 결과와 구현의 `pending_verification`·`blocked` 결과는 stdout에서도 확인할 수 있다. `partial`과 `blocked`의 종료 코드는 `1`이다. 장시간 실행은 같은 프로세스를 기다린다. 전송 전에 패킷을 점검하려면 아래 두 명령으로 나눠 실행한다.

```text
node <skill>/scripts/claude-review.mjs prepare --request <request.json> --out <new-run-directory>
node <skill>/scripts/claude-review.mjs run --run <run-directory>
```

실행기는 CLI 세션에만 `--restricted`, 빈 설정 소스와 `claudeMdExcludes`를 적용한다. 전역 및 프로젝트의 개인 Claude 지침 파일은 원래 위치에 둔다. 구독 로그인과 관리 정책은 유지한다. 검토에는 도구가 없고 구현에는 지정된 로컬 MCP만 연결한다. 실행 파일을 직접 지정해야 할 때는 `--claude`에 네이티브 실행 파일 또는 JS 진입점의 절대 경로를 준다.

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

공통 CLI 확인이 실패하면 대기 작업을 `blocked`로 기록한다. 실행 중에 CLI가 인증 오류 `401`을 반환하면 대기 작업의 배정을 멈추고 진행 중인 세션의 결과를 기다린다. 개별 테스트 실패나 작업의 `blocked`는 다른 작업과 독립적으로 처리한다. 배치 종료 코드 `0`은 모든 리뷰가 완료됐고 구현은 Codex 검증을 기다리는 상태임을 뜻한다. 종료 코드 `1`에서는 `partial` 또는 `failed` 요약과 각 작업의 사유를 확인한다. 이후 `status` 조회에는 구현 작업의 최신 `verified` 또는 `rejected` 판정이 반영된다. 공통 업데이트 기록은 `update.json`에서 확인한다.

## 후속 위임

리뷰가 `partial`·`blocked`이거나 구현이 `blocked`이면 결과의 `requestedFiles`를 확인한다. 예를 들어 `[{"path":"src/caller.ts","reason":"파서 반환값을 호출자가 어떻게 처리하는지 확인해야 합니다."}]`는 읽기 자료 요청이다. Codex가 필요성, 전송 범위와 파일 내용을 확인한 뒤 적절한 파일만 다음 요청의 `files`에 추가한다. 쓰기 권한은 별도로 판단한다. 이전 형식의 결과에 이 필드가 없으면 차단 사유를 확인한다.

후속 `delegate` 또는 `delegate-batch` 요청에는 `parentTaskId`, `parentRun`(이전 작업 디렉터리의 절대 경로), `handoff`를 함께 넣는다. 인계에는 채택한 변경, 검증에서 실패한 테스트와 다음 지시를 적는다. 각 실행은 현재 파일로 작업 사본을 준비하고 결과·테스트를 새로 기록한다.

- **일반 후속 작업**은 기본값인 `"sessionMode":"fresh"`를 사용한다. 선별한 인계와 현재 파일을 새 세션에 전달한다. 추가 자료를 포함하거나 작업 범위가 바뀌면 이 방식을 사용한다.
- **같은 작업을 여러 차례 보완할 예정**이면 최초 요청에 `"sessionMode":"save"`를 지정한다. Claude CLI가 대화 이력을 로컬에 저장한다. Codex 검증 후 기존 작업 설명은 유지하고 보완 지시를 `handoff`에 넣어 `"sessionMode":"resume"`으로 호출한다. 실행기는 직전 결과의 세션에서 분기해 부모와 병렬 후속 작업의 이력을 보존한다. 계속 이어갈 때는 방금 끝난 작업을 부모로 지정한다.
- 재개 시 저장소·작업·승인·모델·적용 지침·읽기/쓰기 파일 목록·테스트와 구현 조건이 일치해야 한다. 같은 파일의 내용은 갱신할 수 있다. 이전 실행이 기본 모드였거나 저장된 이력을 사용할 수 없으면 Codex가 결과를 확인한 뒤 `fresh`로 인계한다.

## Windows 작업 현황

Codex 채팅에서 위임하면 Windows 시스템 트레이의 **Claude 작업 현황** 아이콘이 자동으로 시작된다. 아이콘을 클릭하면 채팅별 실행 수와 대기 수가 표시된다. CLI 준비가 진행 중인 작업은 대기로, 실제 Claude 세션은 실행 중으로 표시한다. 작업이 끝나도 트레이 아이콘이 남으며, 클릭하면 패널에 **휴식 중**이 표시된다. 아이콘이 알림 영역에 바로 보이지 않으면 숨겨진 아이콘 목록에서 찾을 수 있다. 패널은 바깥을 클릭하거나 Esc로 닫는다. 트레이 메뉴에서 모니터를 종료해도 위임 작업은 계속된다. 채팅 제목을 읽을 수 없으면 채팅 ID로 표시한다.

## Claude 5시간 사용량 확인

Windows 트레이 패널을 열면 Codex와 Claude의 사용률과 초기화 시각을 각각 조회한다. 패널이 보이는 동안 분당 한 번 갱신한다. Codex는 로그인된 CLI의 `account/rateLimits/read`를 사용하며, 단독 조회는 `node <skill>/scripts/codex-usage.mjs`로 실행한다.

“클로드 5h 얼마나 남았어?”처럼 요청받으면 `node <skill>/scripts/claude-review.mjs usage`를 실행한다. 이 명령은 기존 구독 로그인을 확인한 뒤 Claude Code의 비대화형 `/usage`를 호출해 `Current session`의 사용률, 잔여율, 리셋 시각을 JSON으로 반환한다. 조회는 모델 호출이나 CLI 업데이트 없이 실행하며, 위임 전후에도 사용자가 조회를 요청한 시점에만 실행한다.

`remainingPercentage`와 `resetLabel`을 사용자에게 알려 준다. `stale`이 참이면 Claude가 마지막으로 확인한 값임을 표시한다. 5시간 사용률이 없거나 오류가 나면 화면에 없는 값을 추정하지 않고 조회 상태를 알린다. [Claude Code 사용량 명령](https://code.claude.com/docs/en/costs#using-the-usage-command)
