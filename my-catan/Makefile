.PHONY: install build test dev start clean

install:
	npm install

build: install
	npm run build

test: install
	npm test

dev: install
	npm run dev

start: build
	npm run start -w @hexlands/server

clean:
	rm -rf packages/shared/dist packages/server/dist packages/client/dist
