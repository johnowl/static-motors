O que é um bitmap
=================

02 Dec 2026

Introdução
----------

Guardar conjuntos de números inteiros é uma tarefa mais comum do que parece: os usuários que acessaram o sistema hoje, os blocos livres de um disco, os processadores em que um programa pode rodar, as linhas de uma tabela que passam em um filtro. Em todos esses casos precisamos responder perguntas como "esse número está no conjunto?", "quais números estão nos dois conjuntos?" e "quantos números o conjunto tem?".

Uma das estruturas mais simples e rápidas para isso é o **bitmap**. Neste artigo vamos ver o que é um bitmap, como as operações de conjunto viram operações de bits, como ele fica guardado na memória, uma implementação completa em JavaScript, onde ele é usado e quais são as suas limitações.

Um bit por número
-----------------

Um bitmap representa um conjunto de números inteiros usando **um bit para cada número possível**. O bit na posição `n` vale 1 se o número `n` está no conjunto, e 0 se não está.

Veja o conjunto {2, 4, 6, 9, 11, 15}, com números de 0 a 15, representado como um bitmap de 16 bits:

![À esquerda, o conjunto com os números 2, 4, 6, 9, 11 e 15. À direita, um bitmap de 16 posições, de 0 a 15, com o bit ligado nas posições 2, 4, 6, 9, 11 e 15 e desligado nas outras.](img/bm0-conjunto.png)

Repare que o bitmap não guarda os números em si. O número é a posição do bit. Por isso, saber se o 9 está no conjunto não exige procurar nada: basta olhar o bit da posição 9.

Operações de conjunto viram operações de bits
---------------------------------------------

A grande vantagem do bitmap aparece quando combinamos conjuntos. Imagine um site com 16 usuários, numerados de 0 a 15, e um bitmap por dia com quem acessou o site naquele dia:

![Quatro linhas de 16 bits, uma coluna por usuário, de 0 a 15. A linha segunda tem bits ligados nos usuários 0, 2, 3, 6, 8, 11, 12 e 14. A linha terça tem bits ligados nos usuários 2, 4, 6, 9, 11 e 15. A linha AND tem bits ligados nos usuários 2, 6 e 11. A linha OR tem bits ligados nos usuários 0, 2, 3, 4, 6, 8, 9, 11, 12, 14 e 15.](img/bm0-operacoes.png)

Cada pergunta sobre os dois dias vira uma operação bit a bit:

- **quem acessou nos dois dias** é a interseção, um `AND`: o bit fica ligado só onde os dois estão ligados. Resultado: os usuários 2, 6 e 11;
- **quem acessou em pelo menos um dia** é a união, um `OR`: o bit fica ligado onde qualquer um dos dois está ligado. Resultado: 11 usuários;
- **quem acessou na segunda mas não na terça** é a diferença, um `AND NOT`: o bit da segunda ligado e o da terça desligado;
- **quem acessou em exatamente um dos dias** é um `XOR`.

E **quantos** usuários estão em um conjunto é só contar os bits ligados, uma operação tão comum que tem nome próprio: `popcount` (de *population count*).

Como o bitmap fica na memória
-----------------------------

Um computador não trabalha com bits soltos, e sim com palavras de 32 ou 64 bits. Por isso um bitmap é guardado como uma sequência de números inteiros, cada um carregando 32 bits do conjunto. Em JavaScript, a estrutura natural para isso é um `Uint32Array`.

A primeira palavra guarda os números de 0 a 31, a segunda os de 32 a 63, e assim por diante. Para achar o bit de um número `n`, dividimos em duas partes:

- `n >>> 5`, que é dividir por 32, dá **qual palavra**;
- `n & 31`, que é o resto da divisão por 32, dá **qual bit** dentro dela.

Veja o número 37: `37 >>> 5` dá 1 e `37 & 31` dá 5, então ele é o bit 5 da palavra 1, porque 37 = 32 + 5. Dentro de cada palavra os bits são numerados da direita para a esquerda, do 0 ao 31:

![Duas palavras de 32 bits, words[0] com os números de 0 a 31 e words[1] com os números de 32 a 63, com os bits numerados de 31 a 0 da esquerda para a direita. Na words[1], o bit 5 está destacado em laranja e representa o número 37.](img/bm0-palavras.png)

Usar `>>>` e `&` em vez de divisão e resto não é só preferência: são operações de um ciclo do processador, e é por isso que dividimos por 32, uma potência de 2.

O código
--------

Veja uma implementação completa de um bitmap em JavaScript, com as operações que vimos:

```js
class Bitmap {
  constructor(size) {
    this.size = size;
    this.words = new Uint32Array(Math.ceil(size / 32)); // 32 bits por palavra
  }

  add(n) {
    this.words[n >>> 5] |= 1 << (n & 31); // liga o bit n
  }

  has(n) {
    return (this.words[n >>> 5] & (1 << (n & 31))) !== 0;
  }

  and(other) {
    const out = new Bitmap(this.size);
    for (let i = 0; i < this.words.length; i++) out.words[i] = this.words[i] & other.words[i];
    return out;
  }

  or(other) {
    const out = new Bitmap(this.size);
    for (let i = 0; i < this.words.length; i++) out.words[i] = this.words[i] | other.words[i];
    return out;
  }

  count() {
    let total = 0;
    for (let w of this.words) {
      while (w !== 0) {
        w &= w - 1; // apaga o bit ligado mais à direita
        total++;
      }
    }
    return total;
  }

  toArray() {
    const out = [];
    for (let n = 0; n < this.size; n++) if (this.has(n)) out.push(n);
    return out;
  }
}
```

Alguns detalhes:

- `1 << (n & 31)` cria um número com só o bit `n & 31` ligado. Com `|=` esse bit é ligado na palavra, sem mexer nos outros; com `&`, o resultado só é diferente de zero se o bit já estava ligado;
- o `and` e o `or` combinam **32 números de uma vez**, uma palavra por vez. Intersectar dois conjuntos de 1 milhão de números custa 31.250 operações, e processadores que trabalham com 64 bits ou com instruções vetoriais fazem ainda mais por ciclo;
- o `count` usa um truque clássico: `w & (w - 1)` apaga o bit ligado mais à direita, então o laço roda uma vez por bit ligado, e não 32 vezes por palavra. Muitas linguagens têm uma instrução própria para isso, mas o JavaScript não tem.

E o exemplo dos acessos:

```js
const segunda = new Bitmap(16);
for (const id of [0, 2, 3, 6, 8, 11, 12, 14]) segunda.add(id);

const terca = new Bitmap(16);
for (const id of [2, 4, 6, 9, 11, 15]) terca.add(id);

segunda.and(terca).toArray(); // [2, 6, 11]
segunda.or(terca).count();    // 11
```

Onde os bitmaps são usados
--------------------------

Bitmaps estão em muitos lugares que usamos todos os dias:

- **Redis**: os comandos `SETBIT` e `BITCOUNT` são muito usados para contar usuários ativos por dia, com um bitmap por dia, exatamente como no nosso exemplo;
- **bancos de dados**: o Oracle tem índices bitmap, ótimos para colunas com poucos valores diferentes, e o PostgreSQL monta bitmaps durante a consulta para combinar mais de um índice (os passos `BitmapAnd` e `Bitmap Heap Scan` que aparecem no `EXPLAIN`);
- **sistemas de arquivos**: o ext4, do Linux, guarda em bitmaps quais blocos do disco estão livres;
- **sistemas operacionais**: o Linux usa máscaras de bits para dizer em quais processadores um programa pode rodar;
- **Bloom filters**: a estrutura que responde "com certeza não está" ou "talvez esteja" usando um bitmap e algumas funções de hash.

As limitações
-------------

O bitmap tem uma limitação importante: **o tamanho depende do maior número possível, e não de quantos números o conjunto tem**. Um bitmap para números de 0 a 999.999 ocupa 125.000 bytes, tanto para guardar 1 milhão de números quanto para guardar 3. Em um conjunto esparso, quase todos os bits são zero e o espaço é desperdiçado.

Outras limitações:

- os números precisam ser inteiros pequenos e não negativos. Ids grandes, como UUIDs, precisam ser mapeados antes para 0, 1, 2...;
- listar os números do conjunto exige percorrer todas as palavras, mesmo que o conjunto tenha poucos números.

Para resolver o problema do espaço existem os **bitmaps comprimidos**, que guardam sequências de zeros de forma compacta e mantêm as operações rápidas. O mais usado hoje é o Roaring bitmap, assunto do próximo artigo.

Conclusão
---------

Como vimos, um bitmap representa um conjunto de inteiros com um bit por número, e com isso interseção, união, diferença e contagem viram operações de bits que o processador faz 32 ou 64 números por vez. A vantagem é a velocidade e a simplicidade: a implementação completa cabe em poucas dezenas de linhas. A desvantagem é o espaço, que cresce com o maior número possível e não com o tamanho do conjunto.

Caso tenha dúvidas ou sugestões, utilize a caixa de comentários abaixo ou entre em contato pelo twitter em @john_owl
