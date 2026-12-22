# Local Cerea trial

Cerea 0.96.0, Pystino 0.46.1, MongoDB and one local model on your own Mac, for one user,
without Docker. It is a throwaway to find out whether the idea is any good, not a product.

## Start

You need a Mac with Apple silicon and about 25 GB of free disk. In Terminal, in this folder:

    bash cerea-trial.sh start

The first start downloads the programs and the model and builds Cerea, so leave it alone for a
while. Your browser then opens Cerea, already signed in. Later starts take seconds.

The model follows your Mac's memory: Gemma 4 E4B (4.2 GB) below 24 GB, 12B (6.7 GB) from 24 GB,
26B (14.3 GB) from 32 GB. To choose, or to use a model file you already have (it is only read):

    bash cerea-trial.sh stop
    bash cerea-trial.sh start medium
    bash cerea-trial.sh start ~/models/some-model.gguf

`open` opens the browser again, `status` shows what runs and how much memory it takes, `logs`
shows the last messages, `stop` stops everything and keeps your chats.

## Remove

    bash cerea-trial.sh remove

It asks first, then deletes `~/cerea-local-trial`, where everything is: programs, model, chats.
Nothing is installed anywhere else. Your Cerea app, other models and settings are not touched.

## What to look at

1. Is the wait before the first word bearable? Cerea sends the model about 7,500 tokens of
   instructions and tools with a chat.
2. Does the model use the tools properly? Ask it to write a document, then to change it.
3. How much memory is left for your other programs (`status`)?

## What is not in it

Agents, connectors, knowledge search, web search, Python sandboxes, Office files, images and the
Pystino console. Memory is off until you turn it on in Cerea's settings.

Don't keep anything important in it: a power cut can damage Pystino's database. The copy from the
last clean stop is `data/pystino.db.last-stop`; with the trial stopped, copy it over `data/pystino.db`.

It listens only on this Mac, on ports 47310 to 47313. MongoDB is used here for your own trial;
its licence (SSPL) is a separate question if Cerea were ever shipped with it.
