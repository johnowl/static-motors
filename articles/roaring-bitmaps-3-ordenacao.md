Ordenação e atualizações em um site estático com Roaring bitmaps
================================================================

02 Dec 2026

Introdução
----------

Nos artigos anteriores vimos como um catálogo de 100.000 carros consegue ter [filtros](roaring-bitmaps-1-filtros.md) e [busca por texto](roaring-bitmaps-2-busca.md) em um site 100% estático, usando Roaring bitmaps no navegador. Filtrar e buscar viram operações de conjunto entre bitmaps, e cada clique leva 1 ou 2 milissegundos.

Neste último artigo da série vamos ver as duas partes que sobram: a **ordenação** (mais baratos, menor quilometragem, mais potentes) e as **atualizações**, ou seja, como o site recebe mudanças de preço, carros novos e carros vendidos sem gerar tudo de novo. No fim, uma comparação honesta com um site que tem um backend respondendo cada chamada.

O site de demonstração está em https://static-motors.johnowl.com.

Bitmaps não sabem ordenar
-------------------------

Um bitmap responde **quais** carros estão no resultado, mas a única ordem que ele conhece é a dos ids. No nosso caso isso já resolve uma ordenação de graça: no build, os carros são numerados por data de anúncio, então "mais recentes primeiro" é simplesmente a ordem dos ids.

Para as outras ordenações, o build gera uma **permutação**: a lista dos ids do carro mais barato ao mais caro, por exemplo. São 4 bytes por carro, 400 KB por ordenação, em um arquivo próprio (`index/sort-<campo>.bin`) que só é baixado quando a pessoa escolhe aquela ordem. Junto com a permutação vem o inverso dela, a **posição** (`rank`) de cada carro naquela ordem.

Dois jeitos de montar a página
------------------------------

Na consulta existem dois casos, e o motor escolhe pelo tamanho do resultado.

**Resultado pequeno** (até 1/16 do catálogo): pegamos os ids do resultado e ordenamos pela posição de cada um. Para os 45 Porsche 911 cupê, ordenar 45 números é instantâneo:

```js
const ids = result.toArray();
const keys = new Float64Array(ids.length);
for (let i = 0; i < ids.length; i++) keys[i] = rank[ids[i]];
const order = Uint32Array.from(ids.keys()).sort((a, b) => keys[a] - keys[b]);
```

**Resultado grande**: ordenar 50.000 ids a cada clique já seria caro. Mas a página só tem 24 carros. Então percorremos a permutação na ordem e pegamos os ids que estão no resultado, até encher a página:

```js
for (let i = 0; i < n; i++) {
  const id = perm[i];
  if (!result.has(id)) continue;
  if (skip > 0) { skip--; continue; }   // páginas anteriores
  out.push(id);
  if (out.length >= limit) return out;
}
```

Como o resultado é grande, a página enche rápido. O `has()` de um Roaring bitmap é uma busca binária na lista de containers e depois, no máximo, uma busca binária dentro do container, então esse laço é barato. A ordem decrescente é o mesmo laço, de trás para frente.

Atualizações sem gerar tudo de novo
-----------------------------------

Um catálogo real muda o tempo todo: carros são vendidos, preços mudam, carros novos chegam. Gerar o índice inteiro a cada mudança não é viável, e trocar arquivos que o navegador já tem em cache também não.

A solução é a mesma que o Lucene usa: **segmentos**.

- O índice **base** fica imutável. Como os arquivos dele nunca mudam, podem ficar em cache no navegador e na CDN.
- Os carros criados ou alterados depois do build vão para um pequeno **segmento delta**, um arquivo com os bitmaps só desses carros.
- As posições da base que deixaram de valer (carro vendido ou alterado) viram **tombstones** (lápides).

O navegador combina tudo na hora da consulta:

```
resultado = (base ∪ delta) − tombstones
```

É isso que o `live()` do primeiro artigo faz: tira do resultado os ids marcados como tombstones. Nos filtros, o bitmap de cada valor de faceta é a união do bitmap da base com o do delta, e as contagens somam.

Intercalando o delta na ordenação
---------------------------------

A ordenação é a parte mais curiosa do delta. Os carros do delta não estão na permutação da base. Em vez de gerar uma permutação nova, cada carro do delta guarda a **posição de inserção** dele na ordem da base: "este carro vem logo antes do carro que está na posição 1.523 da ordem por preço".

Com isso, montar a página é intercalar duas listas ordenadas, como no merge do merge sort, sem precisar saber o preço de nenhum carro. Para o caso do resultado pequeno, uma chave única resolve: um carro da base na posição `r` recebe a chave `2r + 1`, e o carro do delta inserido antes da posição `r` recebe `2r` mais uma fração, que preserva a ordem entre vários carros inseridos no mesmo lugar:

```js
// base id → 2·rank + 1; delta id inserted before base rank r → 2·r + k/(m+1)
const m = ds.length + 1;
const keyOf = new Map(ds.map(([id, r], k) => [id, r * 2 + k / m]));
```

Quando o delta passa de 2.000 carros, um processo de **merge** gera uma base nova, zera o delta e os tombstones. Ele roda em um momento de pouco movimento, ou imediatamente se o delta chegar a 10.000 carros.

Publicando sem quebrar quem está navegando
------------------------------------------

Um visitante pode estar com a página aberta enquanto o site muda. Para não quebrar ninguém, três regras:

1. todo arquivo apontado por um manifesto é **imutável**: um delta novo é um arquivo novo, com outro nome;
2. o `manifest.json` é sempre o **último** arquivo a ser trocado, de forma atômica. Quem lê o manifesto novo encontra todos os arquivos que ele aponta;
3. os arquivos das **duas últimas versões** ficam no disco. Quem ainda está com o manifesto antigo continua funcionando, e quem pedir um arquivo que já não existe recomeça a partir do manifesto novo.

No site de demonstração, um painel de administração grava as mudanças em SQLite, e um publicador transforma cada lote em escritas pontuais: só as páginas afetadas, o novo delta e um novo `manifest.json`. Depois ele envia para o servidor exatamente os arquivos que escreveu, com o manifesto por último. Do clique em "salvar" até a mudança aparecer no site público leva cerca de 8 segundos, sendo 3 deles uma espera proposital para agrupar edições seguidas.

Os números
----------

| | Tamanho na rede |
|---|---|
| uma ordenação (ex.: preço), gzip | 400 KB |
| a mesma, pré-comprimida com Brotli no nível máximo | 220 KB |
| segmento delta com 1 carro | 653 bytes |

As permutações quase não comprimem com o gzip rápido do servidor, porque são números que parecem aleatórios. Pré-comprimir os arquivos no build com Brotli no nível máximo quase corta o tamanho pela metade, e está na nossa lista de melhorias.

Os desafios
-----------

### Cada ordenação é mais um arquivo

Ordenar não é natural para bitmaps. Cada nova ordenação custa uma permutação de 4 bytes por carro. Com quatro ordenações são 1,6 MB, baixados só quando usados, mas ainda assim é peso.

### Mudanças de template

Trocar uma frase do layout base muda todas as 100.000 páginas de carros. Hoje isso exige um "full rebuild" (alguns minutos) e o reenvio de cerca de 1 GB de HTML. Dá para melhorar tirando textos comuns do HTML de cada página, mas é um custo que um backend não tem: lá, basta fazer o deploy da aplicação.

### Atualização não é instantânea

Com um banco de dados, uma mudança de preço aparece na próxima consulta. Aqui ela passa pelo publicador, pelo envio e pelo cache, e leva alguns segundos. Para um catálogo de carros isso é aceitável. Para estoque de uma loja em uma promoção relâmpago, talvez não.

Comparação honesta: site estático com bitmaps × backend respondendo cada chamada
--------------------------------------------------------------------------------

Pensando em um backend bem feito, como Elasticsearch ou Postgres com índices, atrás de uma API:

| | Estático + Roaring bitmaps | Backend por requisição |
|---|---|---|
| Primeira visita | mais pesada: ~1,2 MB de índice | leve: só o HTML e a primeira página |
| Cada clique em um filtro | resultado e contagens em 1 a 2 ms; os cards em uma ida e volta (medido: 230 a 570 ms com os cards vindo do servidor no Brasil; menos com cache na CDN) | uma ida e volta à API + a consulta (medido: 220 a 270 ms até o mesmo servidor) |
| Backend exposto à internet | não: só arquivos estáticos | sim: a API e o banco atrás dela |
| Servidor | arquivos estáticos, cache em CDN | servidores que crescem com o tráfego |
| Custo com pico de acessos | quase nenhum (CDN) | proporcional ao tráfego |
| Funciona offline | em parte: filtros e contagens sim, cards só dos que já foram baixados | não |
| Privacidade das buscas | as buscas não saem do navegador | o servidor vê todas |
| Tamanho do catálogo | confortável até centenas de milhares | milhões sem problema |
| Atualização | segundos (delta) | imediata |
| Relevância na busca, busca geográfica, joins | limitado ao que cabe no índice | completo |
| Preço por cliente, estoque privado, permissões | difícil: o índice é público | natural |
| Mudança de layout | rebuild e reenvio das páginas | deploy da aplicação |
| SEO | páginas estáticas, ótimo | ótimo com renderização no servidor |

Um número real dessa comparação: o site de demonstração está em um servidor no Brasil, e daqui da Holanda cada ida e volta leva cerca de 214 ms. Medindo de ponta a ponta, um clique em um filtro levou de 230 a 570 ms até os cards novos aparecerem, e uma requisição única até o servidor, como faria um backend, levou de 220 a 270 ms. Ou seja, hoje a latência de um clique é praticamente a mesma nos dois modelos: o cálculo local de 2 ms some dentro da ida e volta para buscar os cards. Isso pode melhorar com os arquivos dos cards em cache na CDN, perto do visitante, mas no site de demonstração isso ainda não foi configurado, então não medimos.

Se a latência empata, a vantagem que sobra é outra, e talvez a mais importante: não existe backend exposto à internet. Não há API para atacar, banco de dados para invadir, nem servidor que cai em um pico de acessos. O site é um conjunto de arquivos.

Em resumo, a abordagem estática ganha quando o catálogo é público, de tamanho médio, muito filtrado e com picos de acesso. O backend ganha quando os dados são privados ou personalizados, quando o catálogo é enorme, quando a busca precisa de relevância sofisticada ou quando cada mudança precisa aparecer na hora.

Conclusão
---------

Como vimos, ordenar com bitmaps exige uma estrutura a mais, a permutação, e atualizar sem gerar tudo de novo exige segmentos, como os do Lucene: uma base imutável, um delta pequeno e tombstones, combinados no navegador. A vantagem é que o site continua estático, barato de servir e rápido em cada clique, mesmo recebendo mudanças o tempo todo. A desvantagem é a complexidade do publicador e o custo de mudanças que afetam todas as páginas.

Nesta série vimos que filtros, busca e ordenação de um catálogo de 100.000 itens cabem no navegador, e quando essa troca vale a pena em relação a um backend. No próximo artigo vamos ver em detalhes o processo de atualização cirúrgica: como cada mudança no catálogo vira apenas os arquivos que precisam mudar.

Caso tenha dúvidas ou sugestões, utilize a caixa de comentários abaixo ou entre em contato pelo twitter em @john_owl
