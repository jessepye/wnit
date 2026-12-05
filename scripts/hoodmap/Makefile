# `sam build` (server/template.yaml) runs this to package the map builder for AWS Lambda
# (Python 3.13 on ARM). pip downloads the Linux ARM builds of shapely and numpy, so it works
# on a Mac or a Windows PC without Docker. Needs Python 3 with pip, and make.
PYTHON ?= python3

build-BuilderFunction:
	$(PYTHON) -m pip install --quiet --upgrade --target "$(ARTIFACTS_DIR)" -r requirements.txt \
		--platform manylinux2014_aarch64 --platform manylinux_2_28_aarch64 \
		--implementation cp --python-version 3.13 --only-binary=:all:
	cp aws_builder.py build.py fetch.py cities.json cities-extra.json cities-us.json "$(ARTIFACTS_DIR)/"
	cp -R cities "$(ARTIFACTS_DIR)/"
