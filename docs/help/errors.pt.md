# Erros: quando um comando do t3sm para

## O que quer dizer

O comando parou e diz o que aconteceu. Cada alteração feita até ali foi registada primeiro no diário e pode ser desfeita
com `t3sm rollback --run <id>`. Um comando que para por um erro repõe as datas dos ficheiros que mexeu. Um que é morto
(uma falha, um corte de energia), ou que não as conseguiu repor, deixa-as mudadas: o próximo comando do t3sm que escreve
repõe-nas primeiro, e o `t3sm doctor` lista-as como `pending-mtimes` até lá.

## Os mais comuns

- O T3 Code não está a correr (saída 3): abre-o pelo menu Iniciar ou pelo teu lançador e corre o comando outra vez.
- Sem contacto com o T3 Code (saída 3): fechou ou deixou de responder; abre-o e corre o comando outra vez.
- O T3 Code respondeu de uma forma que o t3sm não conhece (saída 4): nada foi alterado; atualiza o t3sm com
  `t3sm update`.
- Um problema de uso ou de configuração (saída 2): faz o que a mensagem diz. Um comando que escreve precisa de `--yes`
  quando não corre num terminal. Quatro não levam `--yes` e escrevem logo que correm: `t3sm sync`,
  `t3sm doctor --repair`, `t3sm projects unset` e `t3sm update --auto on|off`.
- O t3sm não conseguiu escrever o diário (saída 1): durante uma importação ou uma conversão, o disco estava cheio ou a
  pasta de estado não se podia escrever. O t3sm para antes de esse passo mudar a data de um ficheiro, e a mensagem diz o
  código do erro (como `ENOSPC`). Liberta espaço ou corrige as permissões e corre o comando outra vez. Se ainda houver
  uma data mudada, o próximo comando repõe-na.
- O t3sm não conseguiu escrever na sua pasta de estado (saída 1): o disco estava cheio ou a pasta não se podia escrever
  quando o `t3sm apply` começou ou o `t3sm plan` guardou o plano. O `t3sm apply` para antes de ler o plano e não altera
  nada. Depois do `t3sm plan`, nenhum plano novo ficou guardado (um `plan.md` pode ficar sozinho na pasta da execução):
  o `t3sm apply` ignora-o e continua a usar o plano anterior. Liberta espaço ou corrige as permissões e corre o comando
  outra vez.
- Outra execução do t3sm está a decorrer (saída 0): espera por ela; o `t3sm status` mostra o que está a correr.

## O que fazer

Corre `t3sm doctor`: verifica tudo o que o t3sm precisa e diz o que corrigir. Para reportar um problema, junta o
resultado de `t3sm doctor --json` (os emails vão mascarados e a tua pasta pessoal aparece como ~; lê-o antes de o
partilhares). Para a sincronização em segundo plano, junta as últimas linhas do `logs/sync.log`: um ciclo falhado
termina com `step=`, `reason=` ou `errno=` (vê `t3sm help watcher`).
