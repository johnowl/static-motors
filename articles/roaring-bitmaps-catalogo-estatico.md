Filtros, busca e ordenação em um site estático com Roaring bitmaps
=================================================================

02 Dec 2026

Introdução
----------

Quando pensamos em um catálogo com filtros, como uma loja ou um site de carros usados, a arquitetura que vem à cabeça é quase sempre a mesma: o navegador manda os filtros para uma API, a API consulta um banco de dados ou um Elasticsearch e devolve a página de resultados. Cada clique em um filtro vira uma requisição.

Neste artigo vamos ver uma alternativa: um catálogo com 100.000 carros, 18 facetas com contagens, filtros por faixa de preço e quilometragem, busca por texto e quatro ordenações, tudo funcionando em um site 100% estático.

Faceta é o nome que se dá a cada característica pela qual dá para filtrar a lista, como marca, combustível ou tipo de carroceria. É aquele bloco de checkboxes na lateral de uma loja online, em que cada opção mostra entre parênteses quantos itens você vai encontrar se marcá-la: "Diesel (2.315)", "Gasolina (4.120)". Essa contagem muda a cada filtro escolhido, e é uma das partes mais caras de calcular.

Não existe backend respondendo às buscas. Quem faz o trabalho é o navegador, usando uma estrutura de dados chamada **Roaring bitmap**.

Vamos ver o que é um Roaring bitmap, como o usamos para responder cada parte da consulta, o código fonte das partes principais, os desafios que apareceram e, no fim, uma comparação honesta com um site que tem um backend respondendo cada chamada.

O site de demonstração está em https://static-motors.johnowl.com.

O problema
----------

Uma busca em um catálogo com facetas precisa responder, a cada clique, quatro coisas:

1. quais carros passam nos filtros (por exemplo, BMW **ou** Audi, **e** diesel, **e** entre 10 e 30 mil euros);
2. quantos carros cada valor de cada faceta teria se fosse selecionado (o "Audi (412)" ao lado do checkbox);
3. a página atual de resultados, na ordem escolhida (mais baratos, menor quilometragem...);
4. tudo isso combinado com uma busca por texto livre.

Se fizermos isso de forma ingênua no navegador, com `Array.filter` sobre 100.000 objetos, cada clique leva de 400 ms a quase 2 segundos, porque as contagens exigem filtrar a lista várias vezes. É lento demais. A solução é tratar os filtros como **conjuntos de ids** e fazer operações de conjunto, que é exatamente o que um bitmap faz bem.

O que é um bitmap
-----------------

Um bitmap representa um conjunto de números inteiros usando um bit por número possível. Se os carros têm ids de 0 a 99.999, o conjunto "carros a diesel" é uma sequência de 100.000 bits, em que o bit `n` vale 1 se o carro `n` é a diesel.

A vantagem é que operações de conjunto viram operações de bits:

- **interseção** (diesel **e** BMW) é um `AND` bit a bit;
- **união** (BMW **ou** Audi) é um `OR`;
- **diferença** (todos **menos** os vendidos) é um `AND NOT`;
- **contar** quantos elementos o conjunto tem é contar bits ligados (o famoso `popcount`).

Um processador faz `AND` em 32 ou 64 bits de uma vez, então intersectar dois conjuntos de 100.000 elementos custa algo como 3.000 operações.

O problema é o espaço. Um bitmap simples de 100.000 bits ocupa 12,5 KB, não importa se o conjunto tem 100.000 carros ou só 45 (os Porsche 911 cupê, por exemplo). Com centenas de valores de facetas, a maior parte deles com poucos carros, isso desperdiça muito espaço e muita banda.

O que é um Roaring bitmap
-------------------------

O Roaring bitmap resolve esse problema dividindo o conjunto em pedaços e escolhendo, para cada pedaço, a representação mais barata. Ele foi proposto por Daniel Lemire e colegas em 2014 e hoje é usado por Lucene, Elasticsearch, Apache Druid, Apache Spark, ClickHouse e muitos outros.

A ideia é simples:

- um id de 32 bits é dividido em duas metades;
- os 16 bits de cima escolhem um **container** (um pedaço de até 65.536 ids);
- os 16 bits de baixo são guardados dentro do container.

Cada container tem uma de duas formas:

- **ArrayContainer**: um array ordenado de valores de 16 bits, 2 bytes por id. Bom para conjuntos esparsos;
- **BitmapContainer**: um bitmap fixo de 65.536 bits, 8 KB. Bom para conjuntos densos.

O ponto de troca é 4.096 elementos, porque 4.096 × 2 bytes = 8 KB, exatamente o tamanho do bitmap. Abaixo disso o array é menor, acima disso o bitmap é menor.

A implementação que usamos é uma versão mínima, imutável, em JavaScript puro, com cerca de 700 linhas. O mesmo arquivo roda no Node (na hora de gerar o site) e no navegador (na hora de consultar). Veja o começo do arquivo `src/roaring.js`:

```js
// A 32-bit id is split in two halves:
//   - the high 16 bits select a *container* (keys[] is sorted),
//   - the low 16 bits are stored inside that container.
// A container holding <= 4096 values is an ArrayContainer (sorted Uint16Array,
// 2 bytes per value). Above that it becomes a BitmapContainer (65536 bits =
// 8 KB, fixed). 4096 * 2 bytes = 8 KB is exactly the break-even point.

export const ARRAY_MAX = 4096;

class ArrayContainer {
  constructor(values) {
    this.values = values; // sorted Uint16Array
  }
  has(v) {
    // binary search over the sorted values
    const a = this.values;
    let lo = 0;
    let hi = a.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >>> 1;
      if (a[m] < v) lo = m + 1;
      else if (a[m] > v) hi = m - 1;
      else return true;
    }
    return false;
  }
}
```

A interseção de dois Roaring bitmaps percorre as duas listas de containers como um merge de listas ordenadas. Só os containers com a mesma chave são combinados, e cada par usa o algoritmo mais rápido para as suas formas (array com array, array com bitmap ou bitmap com bitmap):

```js
and(other) {
  const keys = [];
  const containers = [];
  let i = 0;
  let j = 0;
  while (i < this.keys.length && j < other.keys.length) {
    const a = this.keys[i];
    const b = other.keys[j];
    if (a < b) i++;
    else if (a > b) j++;
    else {
      const c = and(this.containers[i], other.containers[j]);
      if (c !== null) {
        keys.push(a);
        containers.push(c);
      }
      i++;
      j++;
    }
  }
  return new RoaringBitmap(keys, containers);
}
```

Uma decisão importante: toda operação devolve um bitmap novo e nunca altera os de entrada. Com isso, os containers podem ser compartilhados entre bitmaps e podem ser views diretas (sem cópia) sobre o `ArrayBuffer` que veio da rede.

Como usamos
-----------

O trabalho é dividido em duas etapas: o **build**, que roda uma vez e gera arquivos estáticos, e a **consulta**, que roda no navegador a cada clique.

### No build: um índice invertido feito de bitmaps

Primeiro, cada carro recebe um id de 0 a 99.999. O build ordena os carros por data de anúncio antes, então "mais recentes primeiro" é simplesmente a ordem dos ids. Depois o indexador (`src/indexer.js`) gera:

| Arquivo | O que tem |
|---|---|
| `index/core.bin` | um Roaring bitmap para cada valor de cada faceta e para cada flag ("sem acidentes", "garantia"...) |
| `index/range-<campo>.bin` | para preço, ano, quilometragem, potência e autonomia: a coluna de valores e 32 bitmaps de faixas |
| `index/sort-<campo>.bin` | uma permutação dos ids na ordem daquele campo |
| `search/index.bin` | um bitmap por palavra, para a busca por texto |
| `cards/<n>.json` | os dados que o card mostra, 16 carros por arquivo |
| `manifest.json` | onde está cada coisa |

É o mesmo princípio de um índice invertido de um motor de busca: para cada termo ("make=BMW", "fuel=diesel", a palavra "tdi"), a lista dos documentos que o contêm. A diferença é que a lista é um Roaring bitmap.

Os containers do tipo array são gravados com codificação delta e varint (a diferença para o valor anterior, em 1 a 3 bytes), o que deixa o arquivo menor que os 2 bytes por id da memória.

### No navegador: filtros como álgebra de conjuntos

Ao abrir a home, o navegador baixa o `manifest.json` e o `core.bin`. A partir daí, aplicar um filtro é combinar bitmaps. Dentro de uma faceta os valores são combinados com `OR` (BMW **ou** Audi) e entre facetas com `AND` (marca **e** combustível). Veja a parte do motor de consulta (`src/engine.js`) que monta a cláusula de uma faceta:

```js
facetClause(facet, terms) {
  const selected = terms[facet.field] ?? [];
  const bitmaps = selected.map((k) => facet.byKey.get(k)?.bitmap).filter(Boolean);
  if (bitmaps.length === 0) return null;
  return facet.op === "and" ? RoaringBitmap.andMany(bitmaps) : RoaringBitmap.orMany(bitmaps);
}
```

E o resultado da consulta é a interseção de todas as cláusulas:

```js
const clauses = this.clauses(state); // facet -> bitmap
const result = clauses.size
  ? this.live(RoaringBitmap.andMany([...clauses.values()]))
  : this.all;
```

O `live()` remove do resultado os carros que foram apagados ou alterados depois do build (vamos falar disso mais adiante).

### As contagens das facetas

Essa é a parte que mais pesa em uma implementação ingênua, e onde o bitmap mais ajuda. A regra de usabilidade é: a contagem de cada valor de uma faceta é calculada **sem o filtro da própria faceta**. Assim, com "BMW" selecionado, o "Audi" continua mostrando quantos carros você ganharia ao marcá-lo também.

Para cada valor, a conta é a cardinalidade da interseção entre o resultado "sem a própria faceta" e o bitmap daquele valor. O `andCardinality` conta os bits sem criar o bitmap da interseção:

```js
for (const facet of this.facets) {
  const base = facet.op === "and" ? result : baseWithout(facet.parent ?? facet.field);
  const out = new Uint32Array(facet.values.length);
  for (let i = 0; i < out.length; i++) {
    out[i] = base.andCardinality(facet.values[i].bitmap);
  }
  counts[facet.field] = out;
}
```

São centenas de interseções por clique, e mesmo assim tudo leva 1 ou 2 milissegundos.

### Faixas de valores

Bitmaps são ótimos para valores discretos, mas preço e quilometragem são números contínuos. Para eles o build gera 32 "baldes" com quantidades parecidas de carros, cada um com seu bitmap, mais a coluna com o valor de cada carro.

Na consulta, os baldes inteiramente dentro da faixa entram direto, e só os dois baldes que cruzam as bordas são refinados olhando a coluna:

```js
for (const b of r.buckets) {
  if (b.max < min || b.min > max) continue;           // fora da faixa
  if (b.min >= min && b.max <= max) {                 // inteiro dentro
    parts.push(b.bitmap);
    continue;
  }
  const ids = [];                                     // na borda: olha a coluna
  b.bitmap.forEach((id) => {
    const v = r.column[id];
    if (v >= min && v <= max) ids.push(id);
  });
  if (ids.length) parts.push(RoaringBitmap.fromSorted(ids));
}
return RoaringBitmap.orMany(parts);
```

### Ordenação

Aqui o bitmap não ajuda diretamente: um bitmap sabe **quais** ids estão no conjunto, mas a sua ordem natural é a do id. Para ordenar por preço, o build gera uma permutação: a lista dos ids do carro mais barato ao mais caro (4 bytes por carro, 400 KB por ordenação).

Na consulta existem dois casos:

- **resultado pequeno** (até 1/16 do catálogo): pegamos os ids do resultado e ordenamos pela posição de cada um na permutação;
- **resultado grande**: percorremos a permutação na ordem e pegamos os ids que estão no resultado, até encher a página. Como o resultado é grande, a página enche rápido.

```js
// resultado grande: percorre a ordem do campo e pega quem está no resultado
for (let i = 0; i < n; i++) {
  const id = perm[i];
  if (!result.has(id)) continue;
  if (skip > 0) { skip--; continue; }
  out.push(id);
  if (out.length >= limit) return out;
}
```

O `has()` de um Roaring bitmap é uma busca binária na lista de containers e depois, no máximo, uma busca binária dentro do container, então esse laço é barato.

### Busca por texto

A busca é um índice invertido de palavras: o build quebra o título e a versão de cada carro em palavras normalizadas ("2.0 TDI Highline" vira `2.0`, `tdi`, `highline`) e gera um bitmap por palavra. A consulta faz `AND` das palavras digitadas. A última palavra é tratada como prefixo enquanto a pessoa digita, existem sinônimos ("vw" → volkswagen) e palavras desconhecidas são corrigidas por distância de edição. O resultado da busca é só mais um bitmap, que entra no mesmo `AND` dos filtros.

O índice de busca tem cerca de 385 KB comprimido e só é baixado quando a pessoa começa a digitar.

### Atualizações sem gerar tudo de novo

Um catálogo real muda o tempo todo: carros são vendidos, preços mudam. Gerar o índice inteiro a cada mudança não é viável, e trocar arquivos que o navegador já tem em cache também não.

A solução é a mesma que o Lucene usa: **segmentos**. O índice base fica imutável. Os carros alterados ou criados depois do build ficam em um pequeno **segmento delta**, e as posições da base que deixaram de valer viram **tombstones** (lápides). O navegador combina tudo na hora da consulta:

```
resultado = (base ∪ delta) − tombstones
```

Para a ordenação, cada carro do delta guarda a sua posição de inserção na ordem da base, e as duas listas ordenadas são intercaladas como em um merge. Quando o delta passa de 2.000 carros, um processo de **merge** gera uma base nova.

No site de demonstração, um painel de administração grava as mudanças em SQLite, e um publicador transforma cada lote em escritas pontuais: só as páginas afetadas, o novo delta e um novo `manifest.json`, sempre escrito por último. Do clique em "salvar" até a mudança aparecer no site público leva cerca de 8 segundos, sendo 3 deles uma espera proposital para agrupar edições seguidas.

Os números
----------

Medimos o motor de consulta contra duas implementações com `Array.filter`, calculando a mesma coisa: total, contagens de todas as facetas e a primeira página ordenada. A **ingênua** filtra a lista de novo para cada faceta. A de **uma passada** percorre os carros uma única vez, testa cada grupo de filtros e já conta as facetas no caminho, que é o que uma pessoa faria com um pouco de cuidado. Os tempos são de um MacBook com Node 20:

| Consulta | Resultados | Roaring p50 / p95 | Ingênua p50 | Uma passada p50 |
|---|---|---|---|---|
| sem filtros | 99.997 | 0,02 ms / 0,05 ms | 1.789 ms | 646 ms |
| BMW, diesel | 2.072 | 1,88 ms / 2,00 ms | 385 ms | 103 ms |
| SUV, €10k–30k, 2018+ | 14.664 | 0,98 ms / 1,09 ms | 1.145 ms | 358 ms |
| VW ou Audi ou Škoda, automático, GPS + CarPlay, sem acidentes | 7.091 | 1,71 ms / 1,84 ms | 808 ms | 345 ms |
| Porsche 911, cupê, < 50 mil km | 45 | 0,61 ms / 0,73 ms | 502 ms | 151 ms |

Um aviso honesto sobre essa tabela: a linha "sem filtros" é quase de graça para o bitmap porque as contagens já vêm prontas do build, então a comparação justa são as outras linhas, em que o Roaring é de 55 a 360 vezes mais rápido que a versão de uma passada. Uma versão em JavaScript muito otimizada, guardando cada campo em um `TypedArray` em vez de objetos, diminuiria essa diferença, mas não medimos isso. O que dá para afirmar é que, com objetos JavaScript comuns, 100.000 itens já ficam lentos demais para responder a cada clique.

E o que trafega pela rede, medido no site publicado:

| Arquivo | Quando é baixado | Tamanho na rede |
|---|---|---|
| `manifest.json` | sempre | 12 KB |
| `core.bin` (todas as facetas e flags) | ao abrir a home | 1,19 MB |
| JavaScript da aplicação | ao abrir a home | 28 KB |
| cards (16 carros) | por página de resultados | 1,5 KB |
| índice de busca | ao começar a digitar | 385 KB |
| uma faixa (ex.: preço) | ao usar o filtro | 270 a 500 KB |
| uma ordenação (ex.: preço) | ao escolher a ordem | 400 KB |

Os desafios
-----------

### 1. O download inicial

Esse é o preço principal. Antes do primeiro filtro, o navegador precisa de 1,2 MB de índice. Em uma conexão 4G isso leva de 1 a 2 segundos. Depois de baixado, porém, cada clique custa 1 a 2 ms e nenhuma requisição. Para diminuir o impacto, a página inicial é HTML pronto (com os primeiros resultados já renderizados) e o índice é baixado em paralelo. As faixas, as ordenações e a busca só são baixadas quando usadas.

### 2. A compressão que não estava acontecendo

Ao medir para este artigo, descobri que os arquivos `.bin` estavam sendo servidos **sem compressão**. O Caddy e o Cloudflare só comprimem por padrão tipos de texto, e os índices saem como `application/octet-stream`. Ligando a compressão para eles, o `core.bin` caiu de 1,66 MB para 1,19 MB. As permutações de ordenação quase não comprimem com o gzip rápido do servidor, porque são números que parecem aleatórios. Pré-comprimir os arquivos no build com Brotli no nível máximo deixaria a de preço com 220 KB em vez de 400 KB.

### 3. Ordenar não é natural para bitmaps

Bitmaps respondem "quem", não "em que ordem". Cada ordenação custa uma permutação de 4 bytes por carro, e com o delta é preciso intercalar duas ordens. Funciona bem, mas cada nova ordenação é mais um arquivo de 400 KB.

### 4. Ids densos

Roaring bitmaps funcionam melhor com ids pequenos e próximos (0, 1, 2...). Os ids reais dos carros precisam ser mapeados para posições, e esse mapa precisa ser estável entre o build e as atualizações. Carros novos ganham posições no fim, no segmento delta, até o próximo merge.

### 5. Consistência durante a publicação

Um visitante pode estar com a página aberta enquanto o site muda. Para não quebrar ninguém, todo arquivo apontado por um manifesto é imutável, o `manifest.json` é sempre o último a ser trocado e os arquivos das duas últimas versões ficam no disco. Quem pedir um arquivo que já não existe recomeça a partir do manifesto novo.

### 6. Mudanças de template

Trocar uma frase do layout base muda todas as 100.000 páginas de carros. Hoje isso exige um "full rebuild" (cerca de 3 minutos) e o reenvio de 1 GB de HTML. Dá para melhorar tirando textos comuns do HTML de cada página, mas é um custo que um backend não tem.

### 7. O tamanho do catálogo

100.000 carros cabem bem. Para catálogos de milhões de itens (o AutoScout24 tem 2,2 milhões de anúncios), o índice passaria de 20 MB e precisaria ser dividido, por exemplo por país ou por marca, baixando só o pedaço necessário.

Comparação honesta: site estático com bitmaps × backend respondendo cada chamada
--------------------------------------------------------------------------------

Pensando em um backend bem feito, como Elasticsearch ou Postgres com índices, atrás de uma API:

| | Estático + Roaring bitmaps | Backend por requisição |
|---|---|---|
| Primeira visita | mais pesada: ~1,2 MB de índice | leve: só o HTML e a primeira página |
| Cada clique em um filtro | 1 a 2 ms, sem rede | uma ida e volta à API + a consulta (de 50 a 300 ms) |
| Servidor | arquivos estáticos, cache em CDN | servidores que crescem com o tráfego |
| Custo com pico de acessos | quase nenhum (CDN) | proporcional ao tráfego |
| Funciona offline | sim, depois do primeiro acesso | não |
| Privacidade das buscas | as buscas não saem do navegador | o servidor vê todas |
| Tamanho do catálogo | confortável até centenas de milhares | milhões sem problema |
| Atualização | segundos (delta) | imediata |
| Relevância na busca, busca geográfica, joins | limitado ao que cabe no índice | completo |
| Preço por cliente, estoque privado, permissões | difícil: o índice é público | natural |
| Mudança de layout | rebuild e reenvio das páginas | deploy da aplicação |
| SEO | páginas estáticas, ótimo | ótimo com renderização no servidor |

Um número real dessa comparação: o site de demonstração está em um servidor no Brasil, e daqui da Holanda cada ida e volta leva 214 ms. Com um backend respondendo cada clique, esse seria o tempo mínimo de cada filtro. Com os bitmaps no navegador, depois do primeiro carregamento, o filtro responde em 2 ms, não importa onde está o servidor.

Em resumo, a abordagem estática ganha quando o catálogo é público, de tamanho médio, muito filtrado e com picos de acesso. O backend ganha quando os dados são privados ou personalizados, quando o catálogo é enorme ou quando a busca precisa de relevância sofisticada.

Conclusão
---------

Como vimos, Roaring bitmaps transformam filtros, contagens e busca em operações de conjunto baratas o bastante para rodar no navegador, e com isso um catálogo de 100.000 itens pode ser um site estático, sem nenhum servidor respondendo às buscas. A principal vantagem é a velocidade de cada interação e o custo quase nulo de servir o site. A principal desvantagem é o download inicial do índice e a dificuldade com dados privados ou catálogos muito grandes.

Caso tenha dúvidas ou sugestões, utilize a caixa de comentários abaixo ou entre em contato pelo twitter em @john_owl
