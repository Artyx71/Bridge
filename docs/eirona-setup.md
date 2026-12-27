# EIRONA · read-only

Из каталога Bridge выполните команды ниже. Укажите путь к клону с origin Artyx71/eirona. Используйте отдельный state при первой проверке. Для чтения необходимы gh, штатный доступ к репозиторию и Project, Git, zip и unzip.

```bash
npm ci
npm run build
export BRIDGE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}/bridge-review"
profile=profiles/eirona.example.json
repo=../eirona-app
function bridge_delivery() {
  node dist/runtime/cli.js delivery "$@" --home "$BRIDGE_HOME" --project "$profile" --repo "$repo"
}
bridge_delivery init
bridge_delivery doctor
bridge_delivery scan --dry-run --json
bridge_delivery plan
bridge_delivery simulate --issue 67 --dry-run
bridge_delivery start --once --dry-run
bridge_delivery queue
bridge_delivery status
node dist/runtime/cli.js serve --home "$BRIDGE_HOME" --port 4584
```

Откройте http://127.0.0.1:4584/?delivery=1. При отсутствии актуального SHA в клоне сканер использует временный bare-клон. Путь localPath разрешается относительно текущего каталога. Параметр --issue выбирает карточку для просмотра, права он не выдаёт. init проверяет окружение и создаёт локальный handshake. simulate показывает план и пакет без вызовов Codex. Все команды delivery печатают JSON по умолчанию, кроме цикла сервиса.

## Решения владельца

Никакая команда ниже не снимает блокировку registered-slot. В штатной схеме нужны доверенная регистрация через tooling/local.sh, отдельные порты, TEST, изоляция от DEV и Docker владельца, проверенные setup, doctor и pre-commit, согласованная передача через tooling/delivery.py. Свободный порт не резервирует слот. Оставьте политику выключенной. Не подменяйте adapter для обхода блокировки. Обязательные проверки и алиасы уточняются по текущему package.json. check включает Cargo, smoke использует TEST, stories включает a11y. Отдельная приёмка языка и дизайна остаётся у людей.

Для другого, подготовленного изолированного проекта скопируйте профиль вне репозитория в приватный каталог, проверьте репозиторий, команды, хуки и разрешённые пути. Заполните approved одним номером либо trustedRange двумя включительными границами номеров Issue. Оставьте allowedLabels пустым, если нет доверенного управления метками. Нужны Ready, допустимый исполнитель, согласованные зависимости и отсутствие исключений. Подготовьте независимое внешнее ревью. Задайте локальный бюджет при осознанном отключении requireKnownWeekly. В проверенной отдельной среде с системным Codex, отдельной авторизацией и без личных файлов подтвердите BRIDGE_ISOLATED_WORKER=1. Это декларация оператора, не средство изоляции.

Только после независимой приёмки разрешите policy.allowProductionWrites и отдельно policy.allowPublication. Для одного разрешённого номера N вызов выглядит так.

```bash
node dist/runtime/cli.js delivery start --project "$HOME/.config/bridge/project.json" --issue "$N" --once --apply
```

Профиль фиксируется хешем на время задания. Изменение требует проверки состояния. Для остановки и восстановления см. [recovery](recovery.md), [systemd](systemd.md) и [настройку ревью](chatgpt-reviewer-setup.md).

The example requires a proposed Actions v1 artifact named from the issue key and tested merge SHA. This is a proposed integration contract. Existing web reports alone do not satisfy it. Map approved checkboxes to pinned behavior tests and review the actual workflow before scheduling. The registered-slot adapter and human language acceptance remain blocked. Never use the isolated demo as a substitute for slot registration.
