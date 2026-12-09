# Quarterly note with *every* feature

*Inline marks*: **bold**, *italic*, ***both***, ~~struck through~~, `inline code`, a [link](https://example.org/page), and **bold with ~~strike~~ and `code`** nested.
A hard break follows this line.  
This is the next line. Escapes: \*not italic\*, 5 \$ not math, a | pipe.

## Math

Inline math sits in a sentence: $E = mc^2$, the roots $x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}$, and Greek $\alpha + \beta \le \Gamma$. Money is fine: costs $5 and $6.

$$
\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}
$$

The editor writes an equation on its own line (a code block in LaTeX) as exactly this:

$$
\int_0^1 x\,dx = \frac{1}{2}
$$

$$\sum_{i=1}^{n} \frac{1}{i^2} = \frac{\pi^2}{6}$$

$$
\begin{pmatrix} a & b \\ c & d \end{pmatrix}
\begin{pmatrix} x \\ y \end{pmatrix}
$$

$$
\begin{aligned} f(x) &= (x+1)^2 \\ &= x^2 + 2x + 1 \end{aligned}
$$

$$
|x| = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}, \qquad \lim_{h \to 0} \frac{f(x+h)-f(x)}{h}, \qquad \hat{x}\,\vec{v}\,\overline{AB}\,\sqrt[3]{8}\,\mathbb{R}
$$

## Lists

- plain bullet
  - nested bullet
    - third level
- another with **bold**

1. first
2. second
   1. nested number
3. third

- [ ] open task
- [x] finished task with $x^2$
  - [ ] nested open task
  - [x] nested done task

## Quote, divider, code

> A quotation that carries *emphasis* and a [link](https://example.org).

---

```python
def greet(name: str) -> str:
    """Say hello."""
    return f"hello {name}"  # a comment
```

## Table

| Item | Qty | Price | Note |
|:-----|----:|:-----:|------|
| **Widget** | 3 | $4 | ~~old~~ new |
| Gadget with `code` | 12 | $\frac{1}{2}$ | see [docs](https://example.org) |
| Escaped \| pipe | 1 | 0 | plain |

## Picture

![A small bar chart](<data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAPAAAACMCAIAAADN17N/AAADhUlEQVR42u3bS2hcVRzA4TO5QzMm2E1Jt3bhQmlj0vThRsHHwkfNoqJUU9O8TNKmBUNjito2PohNFVEDYgxiYw0JlhZUtLWk4qN0EVDUuhJLqN2aImbqRJxpZlxMlRKNRIzpJH7fapi5mWH+95fDvTAn9mMyF2CxKDICBA2CBkGDoBE0LPqgx8bO9Pf1XriQNCYWQ9Dbmh9KJBLfnx0bGjww5x+cTE50dmyvWHmNc8A8BT0+/kNdQ2v5Das31zbO+Qc3Nz5YXl4Ri8WcA+Yj6KHBA6nUzzWbqidTqcpVK0II58+PtzTVbLrv7o72rWsqr80fln9p2uPKVSt2Pbrj4ED/xMRPOx9pra3Z+MD9G05//eXl7/9K35tb6lucAOYp6M21jSUlpcOH3i8pLc0/09O9d0P1xkNHjt15V/VkKvU3b5pO/3pP9b11Da37n+3aUt8yOPzOi739ux9rv/yYsrLlps+ci8/+0NHRUz3P94YQbrv9jij6i/+EbDabfxBF0U033xJCOHny43PnzuafnPxlcmpqKooiQ6cggs6kM5fCzWVzudy0iJPJiUwm83vQ8aKiohDC1MWLA28dKS4uzmazX3w+qmau5E3hNFVr158Y+TCEMHL86B9BX7106Znvvg0hvPfu4T/f4K1Ze+PI8Q9CCJ99+lHfqy8ZNwW0Qu/e2925s23w4Ourq9ZdVXLpwvrJp/fvaGtYtqysorJqyZLiaX+yp2vfE4+3Dw8NRFG857mXjZv/Wmz2v4fu7Nje9HDbddev/Ob0V/u697x9+KjxsYBX6Lr65qe6diUSiXQ680z3C2bHwl6hYVHdFIKgQdAgaBA0ggZBg6BB0AgaBA2CBkGDoBE0CBoEDYIGQSNoEDQUhvj/7Qvf2vTabA775I2t4liIs7JC45IDBA2CBkEjaBA0CBoEDYJG0CBoEDQIGgSNoEHQIGgQNMxoQe4ptC/QrKzQuOQAQYOgQdAgaAQNggZBg6BB0AgaBA2CBkGDoBE0CBoEDf/YFdtTaF+gWVmhQdAIGgQNggZBg6ARNAgaBA2CBkEjaBA0CBoEDYJG0CBomFf/ak+hvW5mVWizskLjkgMEDYIGQSNoEDQIGgQNgkbQIGgQNAgaBI2gQdAgaBA0zChur9vsmVXhz8oKjUsOEDQIGgSNoEHQIGgQNAgaQYOgQdAgaBA0ggZBg6BB0DCj3wBo0eF/rIVaPwAAAABJRU5ErkJggg==>)

Text after the picture, then a second heading.

### Last heading

The end.
