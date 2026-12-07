# O vigilante: a sincronização em segundo plano parada ou atrasada

## O que quer dizer

O vigilante é a sincronização em segundo plano (`t3sm schedule install --watch`): importa as conversas novas uns
minutos depois de acalmarem. O `t3sm status` diz quando ele não está a correr, corre um t3sm antigo, ou os ciclos dele
pararam.

## Porque acontece

- Foi parado, ou terminou sem uma paragem limpa (o computador adormeceu, o processo foi terminado).
- O t3sm foi atualizado e o vigilante não reiniciou na versão nova.
- Para no arranque (o `config.json` não pode ser usado, ou, em Linux e macOS, a pasta do seu socket não é segura): o
  `logs/sync.log` diz `startup-error` ou `socket-dir-unsafe`.
- Os ciclos dele continuam a falhar (T3 Code incompatível, uma conta com a sessão terminada, a autenticação do T3 Code
  recusada).

## O que fazer

- `t3sm schedule restart` para-o em segurança e arranca-o outra vez.
- `t3sm schedule status` mostra a entrada do agendador, o sinal de vida do vigilante e o último ciclo registado.
- Ainda nada instalado: `t3sm schedule install --watch`. Um vigilante que arrancou à mão volta com
  `t3sm sync --watch`.
- Para no arranque, ou os ciclos continuam a falhar: o `t3sm doctor` diz porquê, e o `logs/sync.log` diz onde falharam
  os últimos ciclos (abaixo).
- "Another t3sm run is in progress": uma sincronização está a meio do seu trabalho; os comandos de agendamento só param
  o vigilante entre execuções, por isso tenta outra vez daqui a pouco.
- No Windows, "Acesso negado" do `schtasks.exe /Create`: a tarefa foi criada numa shell aberta como Administrador, e a
  tua própria shell não a consegue substituir. Numa shell aberta como Administrador corre
  `schtasks /Delete /TN "t3code-session-manager sync" /F`; depois, na tua própria shell, `t3sm schedule install --watch --yes`.

## O que o registo e a nova tentativa dizem

- Um ciclo que falha porque o T3 Code esteve inacessível por pouco tempo, ou porque a autenticação dele não respondeu,
  corre mais uma vez ao fim de 5 segundos. O vigilante e o `sync --quiet` agendado fazem-no; um `t3sm sync` manual e o
  `--dry-run` não. Não se repete nada quando o T3 Code simplesmente não está a correr (o vigilante espera por ele),
  nem num problema que repetir não resolve: falta o comando `t3`, o T3 Code não tem a rota de autenticação, ou recusou
  um pedido.
- Quando a segunda tentativa funciona, o registo mostra a linha da falha e depois o ciclo que funcionou. Uma linha de falha termina com a causa em palavras: `step=` (`token`, `ticket` ou
  `revoke`) e `reason=` (como `unreachable`, `timeout`, `refused`, `cli-missing`, `no-route`), e `errno=` para um
  problema de disco (como `ENOSPC`). Nunca leva uma mensagem, um caminho ou um título.
- Se a segunda tentativa funcionar, o `t3sm status` diz "O T3 Code não estava acessível às 14:05; o ciclo seguinte
  funcionou." durante 24 horas. É só uma nota: nada precisa de ti.
- Um ciclo e a sua nova tentativa contam como um só ciclo. Depois de três ciclos falhados seguidos, o `t3sm status` diz
  que a sincronização continua a falhar e a notificação nomeia o passo e a razão em palavras simples (como «pedido de
  bilhete (recusado)»). Um ciclo cuja nova tentativa funciona termina a série e não envia notificação de falha.
