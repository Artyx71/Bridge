# Внешний ChatGPT reviewer

Начальное состояние EXTERNAL_REVIEW_NOT_VERIFIED. Владелец отдельно подключает поддерживаемые Google Drive и GitHub в своей сессии ChatGPT. Проверьте возможность читать ZIP как байты, считать SHA256, читать приватный PR и создавать файлы в закрытой папке. Если план или подключение не поддерживает запись либо расписание, автоматический обмен остаётся заблокированным.

1. В Arch установите rclone через пакетный менеджер. Запустите rclone config самостоятельно, создайте отдельный remote drive. Проверьте rclone version и rclone listremotes. Не публикуйте конфигурацию. Используйте закрытую папку EIRONA-Automation с контролируемым доступом и без публичных ссылок.
2. В приватном профиле задайте transport.root равным drive:EIRONA-Automation. Оставьте trusted=false и политику разработки выключенной. Команда delivery handshake без --apply готовит локальный ZIP без исходников.
3. В отдельной сессии добавьте обе JSON Schema из этой версии Bridge. Скопируйте [полный prompt](../examples/chatgpt-reviewer-prompt.md). Если доступны соответствующие механизмы, настройте периодический запуск с выбранной владельцем частотой.
4. Только для согласованного теста переключите policy.allowTransportTest в true. Выполните команду ниже дважды, второй раз после ответа. Убедитесь, что ответ появился от ожидаемого участника и в каталоге handshake в state создан receipt. Проверьте ACL и установите trusted=true только после проверки. Повторите команду без --apply для чтения локального статуса. Верните allowTransportTest в false.

```bash
node dist/runtime/cli.js delivery handshake --project "$HOME/.config/bridge/project.json" --apply
```

Контрольная сумма подтверждает байты. Подлинность автора она не доказывает. Протокол и ограничения описаны в [external-review-protocol.md](external-review-protocol.md).

Для автоматического допуска нужен отдельный аутентифицированный подписывающий reviewer. Обычный файловый ответ ChatGPT остаётся неподтверждённым. Не передавайте ключи в ChatGPT. До настройки доверенного издателя оставьте reviewer.mode равным unavailable. См. [подписание результата](external-review-protocol.md#authenticated-completion-for-development-reviews).
